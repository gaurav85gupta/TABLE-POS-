

/* ── auth.js ── */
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
      } else {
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
      } else {
    const meta = TF_ROLE_METADATA[normalizedRole] || TF_ROLE_METADATA['staff'] || {};
    _resolvedPerms = meta.permissions || {};
  }
  localStorage.setItem(TF_KEYS.permissions, JSON.stringify(_resolvedPerms));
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
          }
    // Also clear any legacy unscoped keys (pre-Phase-36 remnants)
    localStorage.removeItem('tf_billing_settings');
    localStorage.removeItem('tf_billing_config_ts');
    localStorage.removeItem('tf_billing_logo');
    localStorage.removeItem('tf_restaurant_settings');
  } catch (_clearErr) {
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
        _logSecurityEvent('NO_SESSION', page, '');
    redirectToLogin(base);
    return;
  }

  const role = normalizeRole(getRole());

  if (!role) {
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
        _logSecurityEvent('CROSS_SCOPE_DENIED', page, role);
    redirectByRole(role, base);
    return;
  }
  if (isRestaurantPage && isPlatformRuntime(role)) {
        _logSecurityEvent('CROSS_SCOPE_DENIED', page, role);
    window.location.replace(base + '/superadmin/superadmin.html');
    return;
  }

  // 7F.1E.4 — Restaurant scope check (all platform roles bypass — they have no restaurantId)
  if (!skipScope && !isPlatformRuntime(role)) {
    const rid = getRestaurantId();
    if (!rid) {
            _logSecurityEvent('NO_RESTAURANT_SCOPE', page, role);
      redirectToLogin(base);
      return;
    }
    // Cross-restaurant scope validation
    if (!validateRestaurantScope(rid)) {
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
            _logSecurityEvent('PAGE_ACCESS_DENIED', page, role);
      redirectByRole(role, base);
      return;
    }
  }

  // 7F.1E.3 — Permission gate
  if (requiredPermission && !can(requiredPermission)) {
        _logSecurityEvent('PERMISSION_DENIED', page, role, requiredPermission);
    redirectByRole(role, base);
    return;
  }

  }

// ── 7F.1E.5 — Security event logging helper ─────────────────────
// Logs to ActivityLogger if loaded; always logs to console.
function _logSecurityEvent(reason, page, role, permission) {
  const msg = '[SECURITY] ' + reason + ' — page:' + page + ' | role:' + (role || '(none)') + (permission ? ' | perm:' + permission : '');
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


/* ── tenant-ready.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/tenant-ready.js — Phase 36.2
//  Restaurant Context Ready Utility
//
//  PROBLEM THIS SOLVES:
//    invoice-lifecycle-manager, billing-config-manager, invoice-ledger-manager
//    all load before auth.js has written tf_restaurant_id to localStorage.
//    The old version only polled for tf_restaurant_id — but getRestaurantId()
//    in auth.js ALSO reads from the tf_user object (restaurant_id / restaurantId
//    field on the user JSON). tf_user is written BEFORE tf_restaurant_id during
//    saveSession(), so we must check both sources.
//
//  FIX (Phase 36.2):
//    _getStoredRid() now mirrors getRestaurantId() exactly:
//      1. tf_restaurant_id  (written by setRestaurantContext)
//      2. tf_user.restaurant_id / tf_user.restaurantId  (written by saveSession)
//    This means _tfWhenRestaurantReady fires as soon as EITHER key is present,
//    which is always synchronous on a returning session (keys are already there).
//
//  LOAD ORDER:
//    1. shared/auth.js
//    2. shared/tenant-ready.js   ← this file (immediately after auth.js)
//    3. shared/billing-config-manager.js
//    4. shared/invoice-lifecycle-manager.js
//    5. shared/invoice-ledger-manager.js
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var TF_RID_KEY  = 'tf_restaurant_id';
  var TF_USER_KEY = 'tf_user';

  var _fired     = false;
  var _callbacks = [];
  var _timer     = null;

  // ── Mirrors getRestaurantId() from auth.js exactly ──────────────────────
  // Checks tf_restaurant_id first, then falls back to the restaurant_id /
  // restaurantId field inside the tf_user JSON object.
  function _getStoredRid() {
    try {
      var direct = localStorage.getItem(TF_RID_KEY);
      if (direct) return direct;

      var raw = localStorage.getItem(TF_USER_KEY);
      if (raw) {
        var u = JSON.parse(raw);
        if (u && (u.restaurant_id || u.restaurantId)) {
          return u.restaurant_id || u.restaurantId;
        }
      }
    } catch (e) {}
    return '';
  }

  function _dispatch(rid) {
    if (_fired) return;
    _fired = true;
    if (_timer) { clearInterval(_timer); _timer = null; }
        for (var i = 0; i < _callbacks.length; i++) {
      try { _callbacks[i](rid); } catch (e) {
              }
    }
    _callbacks = [];
  }

  function _tfWhenRestaurantReady(cb) {
    if (typeof cb !== 'function') return;

    // Check immediately — on a returning session the keys are already present
    var rid = _getStoredRid();
    if (rid) {
      // Fire after current call stack so module init order is stable
      setTimeout(function () { cb(rid); }, 0);
      return;
    }

    _callbacks.push(cb);
    if (_callbacks.length > 1) return;  // polling already started

    // Poll every 50ms — faster than before since tf_user arrives very quickly
    var attempts = 0;
    _timer = setInterval(function () {
      attempts++;
      var r = _getStoredRid();
      if (r) {
        _dispatch(r);
      } else if (attempts >= 200) {   // 10s max (200 × 50ms)
                _dispatch('DEFAULT');
      }
    }, 50);

    // Also respond instantly to storage events (cross-tab login / session restore)
    try {
      window.addEventListener('storage', function onStorage(evt) {
        if ((evt.key === TF_RID_KEY || evt.key === TF_USER_KEY) && evt.newValue) {
          var r2 = _getStoredRid();
          if (r2) {
            window.removeEventListener('storage', onStorage);
            _dispatch(r2);
          }
        }
      });
    } catch (e) {}
  }

  // Call this on logout / restaurant switch so next login gets a fresh dispatch
  function _tfResetTenantReady() {
    _fired     = false;
    _callbacks = [];
    if (_timer) { clearInterval(_timer); _timer = null; }
      }

  global._tfWhenRestaurantReady = _tfWhenRestaurantReady;
  global._tfResetTenantReady    = _tfResetTenantReady;

  // ── Auto-fire if restaurantId is already present at script-load time ─────
  // This covers pages where auth.js has already run and the session is live.
  (function () {
    var rid = _getStoredRid();
    if (rid) {
      // Already have it — all future _tfWhenRestaurantReady calls will fire
      // immediately via the fast-path in the function above.
          } else {
          }
  }());

  
}(window));

/* ── api.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/api.js — Centralized API utility layer for TableFlow
//  Loaded AFTER shared/auth.js (depends on getToken, getSaToken, TF_API_BASE)
//
//  Provides:
//    tfApiBase()          — resolve the correct backend base URL
//    tfAuthHeaders()      — standard auth + content-type headers (user token)
//    tfSaHeaders()        — standard auth headers using superadmin token
//    tfGet(url)           — authenticated GET fetch
//    tfPost(url, body)    — authenticated POST fetch
//    tfPatch(url, body)   — authenticated PATCH fetch
//    tfDelete(url)        — authenticated DELETE fetch
//    tfHandleResponse(res)— parse JSON + throw on non-ok
//    saGet(path)          — superadmin-authenticated GET (path relative to API base)
//    saPost(path, body)   — superadmin-authenticated POST
//    saPatch(path, body)  — superadmin-authenticated PATCH
//    saDelete(path)       — superadmin-authenticated DELETE
//
//  Design rules:
//    • Zero business logic — infrastructure only
//    • No rendering, no routing, no workflow code
//    • All existing function names in other files are preserved
//    • Gracefully falls back when auth.js helpers are absent
//    • Never throws synchronously — all errors surface via rejected Promises
// ═══════════════════════════════════════════════════════════════════════════

// ─── Base URL resolution ──────────────────────────────────────────────────────
// Mirrors the BACKEND_URL / API computation already in dashboard.js and
// superadmin.js so every module resolves the same base consistently.
function tfApiBase() {
  if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return 'http://localhost:3000';
  }
  return window.location.origin;
}

// ─── Token retrieval helpers ──────────────────────────────────────────────────
// Delegates to shared/auth.js when available; falls back to direct localStorage
// reads so this file works even if auth.js loads in a different order.
function _tfToken() {
  if (typeof getToken === 'function') return getToken();
  return (
    localStorage.getItem('tf_token') ||
    localStorage.getItem('authToken') ||
    localStorage.getItem('token') ||
    ''
  );
}

function _tfSaToken() {
  if (typeof getSaToken === 'function') return getSaToken();
  return (
    localStorage.getItem('sa_token') ||
    localStorage.getItem('superadmin_token') ||
    null
  );
}

// ─── Header builders ──────────────────────────────────────────────────────────

/**
 * Standard headers for authenticated user requests.
 * Includes Content-Type so callers don't need to repeat it.
 */
function tfAuthHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + _tfToken(),
  };
}

/**
 * Headers for superadmin-authenticated requests.
 * Uses sa_token; Content-Type included for POST/PATCH convenience.
 */
function tfSaHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + (_tfSaToken() || ''),
  };
}

// ─── Response handler ─────────────────────────────────────────────────────────

/**
 * Parse a fetch Response as JSON and throw a descriptive Error on non-2xx.
 * Returns the parsed data object on success.
 *
 * Usage:
 *   const data = await tfHandleResponse(res);
 */
async function tfHandleResponse(res) {
  let data;
  try {
    data = await res.json();
  } catch (_) {
    data = {};
  }
  if (!res.ok) {
    const msg = (data && data.message) ? data.message : ('HTTP ' + res.status);
    throw new Error(msg);
  }
  return data;
}

// ─── User-authenticated fetch wrappers ────────────────────────────────────────
// These use the current user's tf_token.  All paths must be absolute URLs.

/**
 * Authenticated GET request.
 * @param {string} url  Absolute URL
 * @returns {Promise<Response>}
 */
function tfGet(url) {
  return fetch(url, {
    method: 'GET',
    headers: tfAuthHeaders(),
  });
}

/**
 * Authenticated POST request with JSON body.
 * @param {string} url
 * @param {object} body  Will be JSON-serialised
 * @returns {Promise<Response>}
 */
function tfPost(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: tfAuthHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Authenticated PATCH request with JSON body.
 * @param {string} url
 * @param {object} body  Will be JSON-serialised
 * @returns {Promise<Response>}
 */
function tfPatch(url, body) {
  return fetch(url, {
    method: 'PATCH',
    headers: tfAuthHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Authenticated DELETE request.
 * @param {string} url
 * @returns {Promise<Response>}
 */
function tfDelete(url) {
  return fetch(url, {
    method: 'DELETE',
    headers: tfAuthHeaders(),
  });
}

// ─── Superadmin fetch wrappers ────────────────────────────────────────────────
// These accept a path relative to tfApiBase() and use the sa_token.
// They mirror the apiGet / apiPost / apiPatch helpers that currently live
// inside superadmin.js, extracted here so they can be reused safely.

/**
 * Superadmin-authenticated GET.
 * @param {string} path  e.g. '/admin/restaurants'
 * @returns {Promise<Response>}
 */
function saGet(path) {
  return fetch(tfApiBase() + path, {
    method: 'GET',
    headers: tfSaHeaders(),
  });
}

/**
 * Superadmin-authenticated POST.
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
function saPost(path, body) {
  return fetch(tfApiBase() + path, {
    method: 'POST',
    headers: tfSaHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Superadmin-authenticated PATCH.
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
function saPatch(path, body) {
  return fetch(tfApiBase() + path, {
    method: 'PATCH',
    headers: tfSaHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Superadmin-authenticated DELETE.
 * @param {string} path
 * @returns {Promise<Response>}
 */
function saDelete(path) {
  return fetch(tfApiBase() + path, {
    method: 'DELETE',
    headers: tfSaHeaders(),
  });
}

// ─── Expose on window for non-module scripts ──────────────────────────────────
// All functions are assigned to window so they are accessible globally,
// matching the pattern used by auth.js and all existing dashboard scripts.
window.tfApiBase       = tfApiBase;
window.tfAuthHeaders   = tfAuthHeaders;
window.tfSaHeaders     = tfSaHeaders;
window.tfHandleResponse = tfHandleResponse;
window.tfGet           = tfGet;
window.tfPost          = tfPost;
window.tfPatch         = tfPatch;
window.tfDelete        = tfDelete;
window.saGet           = saGet;
window.saPost          = saPost;
window.saPatch         = saPatch;
window.saDelete        = saDelete;

/* ── eventbus.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/eventbus.js — TableFlow Centralized Local Event Bus
//  Phase 6D.1 — BroadcastChannel + EventBus Realtime Sync
//  (Previously Phase 6C.1 — Frontend Foundation)
//
//  Architecture:
//    UI Action → eventBus.emit() → registered listeners → notify / sound / log
//                                ↓
//                        BroadcastSync bridge (broadcast-sync.js)
//                                ↓
//                   BroadcastChannel → other tabs/windows
//                                ↓
//                        eventBus.emit() in each receiving tab
//                                ↓
//                           UI updates instantly
//
//  Features:
//    • eventBus.emit(event, payload?)      — fire a named event
//    • eventBus.on(event, handler)         — subscribe to an event
//    • eventBus.off(event, handler)        — unsubscribe a specific handler
//    • eventBus.once(event, handler)       — subscribe for one fire only
//    • eventBus.clear(event?)              — remove all listeners (optionally for one event)
//    • eventBus.registeredEvents()         — list active event names (debugging)
//    • eventBus.listenerCount(event?)      — count listeners (Phase 6D.1 diagnostic)
//
//  Design rules:
//    • Zero UI, zero DOM manipulation — pure event routing
//    • No external dependencies
//    • Never throws synchronously — bad listeners are caught + logged
//    • All events logged with [EventBus] prefix for traceability
//    • Phase 6D.1: broadcast-sync.js intercepts eventBus.emit() automatically —
//      NO changes required to calling code anywhere in dashboard / kitchen /
//      intelligence. The bridge is entirely in broadcast-sync.js.
//    • Future Socket.IO bridge: attach socket.on() calls inside eventBus.on()
//      without touching any calling code
//
//  Canonical event names (defined as TF_EVENTS constants):
//    ORDER_CREATED, ORDER_UPDATED, ORDER_PREPARED, ORDER_CANCELLED
//    PAYMENT_SUCCESS, PAYMENT_FAILURE
//    PRINTER_ERROR, PRINTER_SUCCESS
//    SYNC_SUCCESS, SYNC_FAILURE, SYNC_OFFLINE
//    CONFIG_UPDATED, SESSION_EXPIRED
//    KDS_NEW_ORDER, KDS_ORDER_LATE
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Canonical Event Name Registry ───────────────────────────────────────
  // Reference these constants instead of raw strings to avoid typos.
  var TF_EVENTS = {
    // Order lifecycle
    ORDER_CREATED:    'ORDER_CREATED',
    ORDER_UPDATED:    'ORDER_UPDATED',
    ORDER_PREPARED:   'ORDER_PREPARED',
    ORDER_CANCELLED:  'ORDER_CANCELLED',

    // Payment (legacy — keep for backward compatibility)
    PAYMENT_SUCCESS:  'PAYMENT_SUCCESS',
    PAYMENT_FAILURE:  'PAYMENT_FAILURE',

    // Phase 7H.10 — Unified Payment Lifecycle Engine
    // Emitted by PaymentLifecycleEngine (payment-lifecycle-engine.js).
    // ⚠ These events carry a full paymentLifecycle object in every payload.
    //
    //   payment:initiated   → settlement popup confirmed; legs registered
    //                          payload: { invoiceNumber, orderId, totalAmount, payments[], settledBy }
    //   payment:partial     → partial payment accepted; remainder outstanding
    //                          payload: { invoiceNumber, orderId, paidAmount, pendingAmount, totalAmount, payments[] }
    //   payment:success     → FULL settlement confirmed (supersedes legacy PAYMENT_SUCCESS)
    //                          payload: { invoiceNumber, orderId, paymentLifecycle, paidAmount, payments[], settledBy }
    //                          NOTE: legacy PAYMENT_SUCCESS is ALSO emitted for backward compat
    //   payment:failed      → settlement attempt rejected / API error (invoice stays UNPAID; retry permitted)
    //                          payload: { invoiceNumber, orderId, reason, amount }
    //   payment:refunded    → previously paid invoice refunded
    //                          payload: { invoiceNumber, orderId, amount, reason, refundedBy }
    //   payment:cancelled   → invoice/order cancelled before full payment
    //                          payload: { invoiceNumber, orderId, reason, cancelledBy }
    //   PAYMENT_PARTIAL     → legacy; emitted by TableSessionManager.savePayment() on partial leg
    //                          payload: { tableId, paidAmount, remaining }
    //
    // Consumers:
    //   dashboard.js           — payment badge, revenue stats, drawer refresh
    //   invoice-ledger-ui.js   — ledger row status, payment timeline drawer
    //   invoice-ledger-manager.js — ledger entry paymentStatus + history
    //   order-invoice-link-engine.js — INVOICE_PAYMENT_SYNCED downstream event
    //   analytics / revenue engine — ONLY fire on payment:success (never partial/pending)
    //
    // CRITICAL RULES:
    //   Revenue MUST only update on payment:success — never on payment:partial/initiated.
    //   Duplicate payment:success for same invoice is blocked by _revenueEmitted guard.
    //   payment:failed does NOT lock the invoice — retry is always permitted.
    PAYMENT_INITIATED:   'payment:initiated',
    PAYMENT_PARTIAL_EV:  'payment:partial',
    PAYMENT_SUCCESS_EV:  'payment:success',
    PAYMENT_FAILED_EV:   'payment:failed',
    PAYMENT_REFUNDED:    'payment:refunded',
    PAYMENT_CANCELLED:   'payment:cancelled',
    PAYMENT_PARTIAL:     'PAYMENT_PARTIAL',   // legacy TableSessionManager event

    // Printer
    PRINTER_ERROR:    'PRINTER_ERROR',
    PRINTER_SUCCESS:  'PRINTER_SUCCESS',

    // Sync / connectivity
    SYNC_SUCCESS:     'SYNC_SUCCESS',
    SYNC_FAILURE:     'SYNC_FAILURE',
    SYNC_OFFLINE:     'SYNC_OFFLINE',

    // Config / session
    CONFIG_UPDATED:   'CONFIG_UPDATED',
    SESSION_EXPIRED:  'SESSION_EXPIRED',

    // Kitchen Display System
    KDS_NEW_ORDER:             'KDS_NEW_ORDER',
    KDS_ORDER_LATE:            'KDS_ORDER_LATE',
    // Phase 7E.5.1 — Kitchen ↔ Table ↔ Counter realtime sync
    KITCHEN_STATUS_UPDATED:    'KITCHEN_STATUS_UPDATED',

    // Phase 7E.5.3 — Kitchen Action Push Notifications
    // Emitted by kitchen.js when chef marks an order Preparing / Prepared / late.
    // Consumed by counter.js (toast) and table.js (badge/state).
    KITCHEN_PREPARING:    'KITCHEN_PREPARING',    // chef started cooking
    KITCHEN_READY:        'KITCHEN_READY',         // order ready for service
    KITCHEN_DELAY_ALERT:  'KITCHEN_DELAY_ALERT',   // order overdue at station

    // Phase 7E.6.4 — Discount Permissions
    DISCOUNT_APPROVED:      'DISCOUNT_APPROVED',
    DISCOUNT_OVERRIDE_USED: 'DISCOUNT_OVERRIDE_USED',

    // Phase 7F.DISCOUNT.INTEL.2 — Discount Intelligence Operations Feed
    DISCOUNT_BLOCKED:          'DISCOUNT_BLOCKED',           // unauthorized attempt
    DISCOUNT_INTEL_UPDATE:     'DISCOUNT_INTEL_UPDATE',      // single new feed event → prepend
    DISCOUNT_INTEL_HYDRATED:   'DISCOUNT_INTEL_HYDRATED',    // localStorage hydration complete → re-render

    // Phase 7G.1 — Order Lifecycle Engine events
    ORDER_DRAFT:          'order:draft',           // cart created / reset to draft
    ORDER_KOT_SENT:       'order:kot_sent',         // KOT dispatched to kitchen
    ORDER_PRINTED_ONLY:   'order:printed_only',     // bill printed, NOT saved (⚠ no analytics)
    ORDER_SAVED:          'order:saved',            // order saved + bill printed → analytics fire
    ORDER_COMPLETED:      'order:completed',        // payment settled
    ORDER_CANCELLED:      'order:cancelled',        // voided / cleared

    // Phase 7G.2 — Draft & Autosave System events
    // These are LOCAL-ONLY events — never affect reports, analytics, or revenue.
    DRAFT_CREATED:        'draft:created',          // new draft started (first item added or session opened)
    DRAFT_UPDATED:        'draft:updated',          // draft autosaved after cart mutation
    DRAFT_RESTORED:       'draft:restored',         // draft recovered after refresh / crash
    DRAFT_CLEARED:        'draft:cleared',          // draft safely removed (order finalized or user cleared)
    DRAFT_ABANDONED:      'draft:abandoned',        // stale draft detected and pruned

    // Phase 7G.3 — KOT Pipeline events
    // Emitted by KOTRuntime (kot-runtime.js). LOCAL-ONLY — never affect revenue.
    KOT_CREATED:          'kot:created',            // payload assembled, pre-print
    KOT_PRINTED:          'kot:printed',            // successfully dispatched to printer / kitchen
    KOT_REPRINTED:        'kot:reprinted',          // reprintKOT() completed
    KOT_FAILED:           'kot:failed',             // print or validation error
    KOT_RESTORED:         'kot:restored',           // KOT state recovered after refresh / reconnect

    // Phase 7G.4 — Print Runtime events
    // Emitted by ThermalPrintRuntime (thermal-print-runtime.js).
    //
    // CRITICAL RULES:
    //   bill:printed  → PRINT ONLY flow  ⚠ NEVER triggers analytics/revenue
    //   bill:saved    → PRINT & SAVE / KOT & PRINT  ✓ analytics already fired by OrderLifecycleEngine
    //   bill:reprinted→ reprintBill()    ⚠ NEVER triggers analytics/revenue/state change
    //   bill:failed   → any print error — payload includes { flow, error, billNumber }
    //   bill:restored → printed session recovered after refresh/crash/Electron restart
    //
    // Consumers:
    //   counter.js  — updates topnav badge, bill-status-banner, settleBtn visibility
    //   table.js    — updates table badge (printed / saved state)
    //   dashboard.js— refreshes order list (bill:saved only)
    BILL_PRINTED:   'bill:printed',     // bill printed, NOT saved — ⚠ no analytics
    BILL_SAVED:     'bill:saved',       // bill printed + order saved  ✓ analytics fired
    BILL_REPRINTED: 'bill:reprinted',   // bill reprinted — ⚠ no analytics, no state change
    BILL_FAILED:    'bill:failed',      // print error (any flow)
    BILL_RESTORED:  'bill:restored',    // printed session recovered (refresh / reconnect)

    // Phase 7H.3 — Print Sequence & Reprint Tracking (PrintSequenceManager)
    // Emitted by PrintSequenceManager on every print / reprint action.
    // ⚠ These events NEVER affect revenue, reports, analytics, or intelligence.
    //
    //   invoice:printed            → first print of a finalized invoice (Layer 3 = PRINT #1)
    //   invoice:reprinted          → reprint recorded — NO new invoice, NO revenue impact
    //   invoice:print_count_updated→ any print action incremented the counter (audit hook)
    //   invoice:audit_updated      → full audit entry written (cashier, device, timestamp)
    //   invoice:reprint_flagged    → printCount exceeded REPRINT_ALERT_THRESHOLD (fraud signal)
    //
    //   Consumers:
    //   dashboard.js — invoice ledger refresh
    //   intelligence.js — owner fraud control panel (future)
    //   broadcast-sync.js — cross-tab reprint notification
    INVOICE_PRINTED:             'invoice:printed',
    INVOICE_REPRINTED:           'invoice:reprinted',
    INVOICE_PRINT_COUNT_UPDATED: 'invoice:print_count_updated',
    INVOICE_AUDIT_UPDATED:       'invoice:audit_updated',
    INVOICE_REPRINT_FLAGGED:     'invoice:reprint_flagged',

    // Phase 7B.BILLING.4 — Live Billing Runtime Connection events
    // Emitted by BillingConfigManager when billing settings change.
    // Consumed by counter.js, print-helpers.js, invoice runtime, KOT runtime.
    //
    //   billing:runtime_connected   → BillingConfigManager connected all live POS systems on init
    //   billing:runtime_updated     → any billing setting changed — full config in payload
    //   billing:gst_runtime_updated → GST-specific change — { gstPercent, cgst, sgst, taxMode, gstEnabled }
    //   billing:print_runtime_updated  → print-affecting fields changed — { invoicePrefix, footerMsg, showGST, showFssai, showPhone }
    //   billing:invoice_runtime_updated → invoice numbering / prefix changed — { invoicePrefix, kotPrefix, orderPrefix, invoiceStart }
    BILLING_RUNTIME_CONNECTED:        'billing:runtime_connected',
    BILLING_RUNTIME_UPDATED:          'billing:runtime_updated',
    BILLING_GST_RUNTIME_UPDATED:      'billing:gst_runtime_updated',
    BILLING_PRINT_RUNTIME_UPDATED:    'billing:print_runtime_updated',
    BILLING_INVOICE_RUNTIME_UPDATED:  'billing:invoice_runtime_updated',

    // Phase 7B.BILLING.7 — Enterprise Print Engine events
    // Emitted by ThermalPrintRuntime and print-helpers.js throughout the print lifecycle.
    //
    //   print:started   → dispatched as soon as a print job begins (pre-build)
    //   print:rendered  → bill content built successfully, about to send to agent
    //   print:completed → print agent confirmed receipt (or Electron fallback OK)
    //   print:failed    → any error in the print pipeline (build or send)
    //   print:reprint   → reprint flow started (wraps bill:reprinted — no analytics)
    //
    // Payload shape (all events):
    //   { billNumber, orderId, table, flow, ts }
    //   print:failed also includes: { error }
    //   print:rendered also includes: { contentLength, showLogo, showGST }
    //   print:completed also includes: { printerName }
    PRINT_STARTED:    'print:started',
    PRINT_RENDERED:   'print:rendered',
    PRINT_COMPLETED:  'print:completed',
    PRINT_FAILED:     'print:failed',
    PRINT_REPRINT:    'print:reprint',

    // Phase 7G.SAVEFIX.5 — Intelligence & Report Reflection Pipeline events
    // Emitted by IntelligencePipeline (analytics-api.js) after a save is committed.
    // Consumed by intelligence.js, dashboard.js, and any report/analytics consumers.
    //
    //   reports:updated    → report + revenue caches invalidated; UI should re-fetch
    //   dashboard:updated  → dashboard metric tiles should refresh
    //   analytics:updated  → granular analytics (items, customers, payments) invalidated
    //   customer:updated   → CRM + customer intelligence caches invalidated
    //   revenue:updated    → Revenue Engine caches invalidated
    //   discount:tracked   → discount analytics registered for a saved order
    //
    // CRITICAL RULES:
    //   These events fire ONLY on order:saved and order:kot_sent.
    //   They NEVER fire on order:printed_only (bill:printed / PRINT ONLY).
    //   Firing on PRINT ONLY would create fake revenue — strictly forbidden.
    REPORTS_UPDATED:      'reports:updated',
    DASHBOARD_UPDATED:    'dashboard:updated',
    ANALYTICS_UPDATED:    'analytics:updated',
    CUSTOMER_UPDATED:     'customer:updated',
    REVENUE_UPDATED:      'revenue:updated',
    DISCOUNT_TRACKED:     'discount:tracked',

    // Phase 7B.BILLING.8 — Centralized Billing Storage Architecture events
    // Emitted by BillingConfigManager (billing-config-manager.js) only.
    // Consumed by any module that needs to react to raw storage operations
    // (e.g. diagnostics, sync indicators, offline persistence monitors).
    //
    //   billing:storage_loaded   → fired after load() reads + validates storage
    //   billing:storage_saved    → fired after save() writes PRIMARY_KEY successfully
    //   billing:storage_repaired → fired when corrupt / missing fields are recovered
    //   billing:storage_synced   → fired after manual sync() is called
    //
    // Payload for all events: { config } (full merged billing config object)
    // billing:storage_repaired also includes: { reason } (string)
    BILLING_STORAGE_LOADED:   'billing:storage_loaded',
    BILLING_STORAGE_SAVED:    'billing:storage_saved',
    BILLING_STORAGE_REPAIRED: 'billing:storage_repaired',
    BILLING_STORAGE_SYNCED:   'billing:storage_synced',

    // Phase 7H.5 — Global Order Search Engine
    // Emitted by GlobalOrderSearchManager on every index / query operation.
    // ⚠ These events NEVER affect revenue, analytics, or print state.
    //
    //   search:index_updated  → search index updated after any order/invoice lifecycle event
    //   search:query_executed → owner/admin executed a search query
    //   search:invoice_found  → invoice-based lookup resolved a result
    //   search:order_found    → order-based lookup resolved a result
    //
    // Consumers:
    //   dashboard.js — renders global search results panel
    //   invoice-ledger-ui.js — secondary search access
    SEARCH_INDEX_UPDATED: 'search:index_updated',
    SEARCH_QUERY_EXECUTED:'search:query_executed',
    SEARCH_INVOICE_FOUND: 'search:invoice_found',
    SEARCH_ORDER_FOUND:   'search:order_found',

    // Phase 7H.8 — Reprint Audit & Fraud Detection Runtime
    // Emitted by InvoiceFraudEngine (invoice-fraud-engine.js).
    // ⚠ These events NEVER affect revenue, reports, analytics, or intelligence.
    //
    //   fraud:flagged               → fraud rule triggered on a print/reprint action
    //                                 payload: { invoiceNumber, orderId, riskLevel, rules[], cashier, ts }
    //   fraud:print_blocked         → a print/reprint was blocked by the fraud engine
    //                                 payload: { invoiceNumber, orderId, reason, cashier, ts }
    //   fraud:unauthorized_attempt  → print attempt by a role without print authority
    //                                 payload: { invoiceNumber, orderId, cashier, role, ts }
    //
    // riskLevel values: 'safe' | 'suspicious' | 'high_risk'
    //
    // Consumers:
    //   invoice-ledger-manager.js  — enriches LedgerEntry with riskLevel + fraudFlags[]
    //   invoice-ledger-ui.js       — renders risk badge + fraud flags timeline in drawer
    //   dashboard (fraud alerts panel) — listens to fraud:flagged for admin toast/panel
    FRAUD_FLAGGED:              'fraud:flagged',
    FRAUD_PRINT_BLOCKED:        'fraud:print_blocked',
    FRAUD_UNAUTHORIZED_ATTEMPT: 'fraud:unauthorized_attempt',
  };

  // ─── Internal listener registry ──────────────────────────────────────────
  // Shape: { eventName: [ handlerFn, ... ] }
  var _listeners = {};

  // ─── Internal logger ─────────────────────────────────────────────────────
  function _log(msg, payload) {
    if (payload !== undefined) {
          } else {
          }
  }

  function _warn(msg, err) {
    if (err !== undefined) {
          } else {
          }
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Subscribe to an event.
   * @param {string}   event    — event name (use TF_EVENTS constants)
   * @param {Function} handler  — called with (payload) when event fires
   * @returns {Function} unsubscribe — call to remove this specific handler
   */
  function on(event, handler) {
    if (typeof handler !== 'function') {
      _warn('on("' + event + '"): handler must be a function — ignored.');
      return function () {};
    }
    if (!_listeners[event]) _listeners[event] = [];
    _listeners[event].push(handler);
    _log('Subscribed → ' + event + ' (total listeners: ' + _listeners[event].length + ')');
    // Return an unsubscribe convenience function
    return function () { off(event, handler); };
  }

  /**
   * Subscribe for exactly one firing of an event.
   * @param {string}   event
   * @param {Function} handler
   * @returns {Function} unsubscribe
   */
  function once(event, handler) {
    function _wrapper(payload) {
      off(event, _wrapper);
      try { handler(payload); } catch (e) { _warn('once handler error on "' + event + '":', e); }
    }
    return on(event, _wrapper);
  }

  /**
   * Unsubscribe a specific handler from an event.
   * @param {string}   event
   * @param {Function} handler  — must be the exact same reference passed to on()
   */
  function off(event, handler) {
    if (!_listeners[event]) return;
    var before = _listeners[event].length;
    _listeners[event] = _listeners[event].filter(function (h) { return h !== handler; });
    var removed = before - _listeners[event].length;
    if (removed > 0) {
      _log('Unsubscribed ← ' + event + ' (' + removed + ' handler(s) removed)');
    }
  }

  /**
   * Remove all listeners, optionally for a specific event.
   * @param {string} [event] — if omitted, clears ALL listeners for ALL events
   */
  function clear(event) {
    if (event) {
      _listeners[event] = [];
      _log('Cleared all listeners for "' + event + '"');
    } else {
      _listeners = {};
      _log('Cleared ALL listeners for ALL events');
    }
  }

  /**
   * Fire an event, calling all registered handlers in subscription order.
   * Errors inside individual handlers are caught so one bad listener never
   * blocks the rest of the chain.
   *
   * @param {string} event    — event name (use TF_EVENTS constants)
   * @param {*}      [payload]— any value passed to each handler
   */
  function emit(event, payload) {
    var handlers = _listeners[event];
    var count    = handlers ? handlers.length : 0;

    _log('emit → ' + event + (count ? ' (' + count + ' listener(s))' : ' (no listeners)'),
         payload !== undefined ? payload : undefined);

    if (!count) return;

    // Snapshot before iteration — handlers may call off() mid-loop
    var snapshot = handlers.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i](payload);
      } catch (err) {
        _warn('Handler #' + i + ' for "' + event + '" threw an error:', err);
      }
    }
  }

  /**
   * Count listeners for a specific event, or total across all events.
   * Phase 6D.1 diagnostic helper — used by BroadcastSync.status().
   * @param {string} [event] — if omitted, returns total across all events
   * @returns {number}
   */
  function listenerCount(event) {
    if (event) {
      return _listeners[event] ? _listeners[event].length : 0;
    }
    return Object.keys(_listeners).reduce(function (total, k) {
      return total + (_listeners[k] ? _listeners[k].length : 0);
    }, 0);
  }

  /**
   * List all currently registered event names (for debugging).
   * @returns {string[]}
   */
  function registeredEvents() {
    return Object.keys(_listeners).filter(function (k) { return _listeners[k].length > 0; });
  }

  // ─── Public object ────────────────────────────────────────────────────────
  var eventBus = {
    on:               on,
    once:             once,
    off:              off,
    clear:            clear,
    emit:             emit,
    registeredEvents: registeredEvents,
    listenerCount:    listenerCount,   // Phase 6D.1
  };

  // ─── Expose globally ─────────────────────────────────────────────────────
  global.eventBus  = eventBus;
  global.TF_EVENTS = TF_EVENTS;

  _log('✅ Event bus initialized (Phase 7H.10). TF_EVENTS registry loaded. Phase 7E.5.3 kitchen push events registered (KITCHEN_PREPARING, KITCHEN_READY, KITCHEN_DELAY_ALERT). Phase 7F.DISCOUNT.INTEL.2 discount intel events registered (DISCOUNT_BLOCKED, DISCOUNT_INTEL_UPDATE, DISCOUNT_INTEL_HYDRATED). Phase 7G.1 lifecycle events registered (order:draft, order:kot_sent, order:printed_only, order:saved, order:completed, order:cancelled). Phase 7G.2 draft autosave events registered (draft:created, draft:updated, draft:restored, draft:cleared, draft:abandoned). Phase 7G.3 KOT pipeline events registered (kot:created, kot:printed, kot:reprinted, kot:failed, kot:restored). Phase 7G.4 print runtime events registered (bill:printed, bill:saved, bill:reprinted, bill:failed, bill:restored). Phase 7B.BILLING.4 live billing runtime events registered (billing:runtime_connected, billing:runtime_updated, billing:gst_runtime_updated, billing:print_runtime_updated, billing:invoice_runtime_updated). Phase 7B.BILLING.7 enterprise print engine events registered (print:started, print:rendered, print:completed, print:failed, print:reprint). Phase 7B.BILLING.8 centralized storage events registered (billing:storage_loaded, billing:storage_saved, billing:storage_repaired, billing:storage_synced). Phase 7G.SAVEFIX.5 intelligence/report reflection pipeline events registered (reports:updated, dashboard:updated, analytics:updated, customer:updated, revenue:updated, discount:tracked). Phase 7H.3 print sequence audit events registered (invoice:printed, invoice:reprinted, invoice:print_count_updated, invoice:audit_updated, invoice:reprint_flagged). Phase 7H.8 fraud detection events registered (fraud:flagged, fraud:print_blocked, fraud:unauthorized_attempt). Phase 7H.10 payment lifecycle events registered (payment:initiated, payment:partial, payment:success, payment:failed, payment:refunded, payment:cancelled, PAYMENT_PARTIAL). BroadcastSync bridge ready (load broadcast-sync.js to activate).');

}(window));

/* ── broadcast-sync.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/print-helpers.js — TableFlow Shared Print Utility
//  Regression fix for Phase 7A extraction.
//
//  Provides:
//    generateKOTText(order)          — plain-text KOT for thermal printer
//    generateKOT(order)              — alias (legacy compat)
//    printKOT(order, _btn)           — send KOT to Print Agent
//    sendToPrinterKOT(content)       — auto-print path (placeOrder)
//    sendKOTToPrint(order)           — direct KOT send (legacy alias)
//    generateBill(orderData, _btn)   — async: build bill + send to agent
//    generateThermalBill(order)      — standalone plain-text bill builder
//    printBill(content, btn, logoUrl)— send pre-built bill to Print Agent
//
//  Both counter.html and dashboard.html load this file BEFORE their
//  page-level script.  All functions are assigned to window so they are
//  accessible globally.
//
//  Depends on:
//    window.PRINT_ENABLED   — set by loadSettings() in each page script
//    window.BILL_PRINTER    — optional: target printer name
//    window.KITCHEN_PRINTER — optional: target printer name
//    window.BACKEND_URL     — set by page script
//    getAuthToken()         — from shared/auth.js
//    showToast()            — defined in each page script (with fallback)
//    eventBus               — from shared/eventbus.js (optional)
//
//  Design rules:
//    • Zero UI rendering — print infrastructure only
//    • Never calls placeOrder, loadOrders, renderAll, or any page function
//    • All existing function signatures are preserved exactly
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Internal helpers ──────────────────────────────────────────────────────

  function _toast(msg, type) {
    if (typeof notify !== 'undefined') {
      var t = type === 'success' ? 'success' : type === 'error' ? 'error' : 'warning';
      notify[t](msg);
    }
    if (typeof showToast === 'function') { showToast(msg, type || 'error'); return; }
    var el = document.getElementById('toast');
    if (el) { el.textContent = msg; el.className = 'toast ' + (type || 'error') + ' show'; setTimeout(function(){ el.className = 'toast'; }, 3500); }
  }

  function _getPrintEnabled() {
    return (typeof PRINT_ENABLED !== 'undefined') ? PRINT_ENABLED : false;
  }

  function _getBillPrinter() {
    return (typeof BILL_PRINTER !== 'undefined' && BILL_PRINTER) ? BILL_PRINTER : undefined;
  }

  function _getKitchenPrinter() {
    return (typeof KITCHEN_PRINTER !== 'undefined' && KITCHEN_PRINTER) ? KITCHEN_PRINTER : undefined;
  }

  function _getBackendUrl() {
    if (typeof BACKEND_URL !== 'undefined' && BACKEND_URL) return BACKEND_URL;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  // ─── KOT duplicate-print guards ────────────────────────────────────────────
  // Declared here so counter + dashboard share the same lock within a tab.
  // Cross-tab dedup is handled by BroadcastSync elsewhere.
  if (!global._kotPrintInProgress)  global._kotPrintInProgress  = false;
  if (!global._kotPrintedOrderIds)  global._kotPrintedOrderIds  = new Set();
  if (!global._printBillInProgress) global._printBillInProgress = false;

  // ═══════════════════════════════════════════════════════════════════
  //  generateKOTText(order) — 80mm thermal KOT, plain-text, 32-char
  // ═══════════════════════════════════════════════════════════════════
  function generateKOTText(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateKOTText] Invalid order:', order);
      return '';
    }

    var W      = 32;
    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);

    var orderId = order['order id'] || order['order_id'] || order.orderId || '-';
    var table   = order['table number'] || order.table || '-';
    var timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    var parsedItems = [];
    if (Array.isArray(order.orderItems) && order.orderItems.length) {
      parsedItems = order.orderItems.map(function(i) {
        return {
          quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
          name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.items) && order.items.length) {
      parsedItems = order.items.map(function(i) {
        return {
          quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
          name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.food) && order.food.length) {
      // KOTRuntime (Phase 7G.3): food is an array of enriched item objects
      parsedItems = order.food.map(function(i) {
        if (typeof i === 'object' && i !== null) {
          return {
            quantity: parseInt(i.qty || i.quantity || 1, 10) || 1,
            name: (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          };
        }
        var s = String(i).trim();
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim() };
        return { quantity: 1, name: s };
      }).filter(function(i) { return i.name; });
    } else {
      // Legacy: food as comma-separated string e.g. '1x Paneer Tikka, 2x Chai'
      var rawFood = typeof order.food === 'string' ? order.food : '';
      parsedItems = rawFood.split(',').map(function(s) { return s.trim(); }).filter(Boolean).map(function(s) {
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim() };
        return { quantity: 1, name: s };
      });
    }

    var itemLines = parsedItems.map(function(item) { return item.quantity + 'x ' + item.name; }).join('\n');

    return [
      '',
      border,
      '      KITCHEN ORDER TICKET',
      '              KOT',
      border,
      'Order : ' + orderId,
      'Table : ' + table,
      'Time  : ' + timeStr,
      dashes,
      'ITEMS:',
      dashes,
      itemLines,
      dashes,
      '',
      '',
    ].join('\n');
  }

  // Alias for legacy compatibility
  function generateKOT(order) {
    return generateKOTText(order);
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printKOT(order, _btn) — manual KOT button handler
  // ═══════════════════════════════════════════════════════════════════
  function printKOT(order, _btn) {
    
    if (!order || typeof order !== 'object') {
      console.error('[printKOT] Invalid order:', order);
      _toast('Order data invalid — cannot print KOT', 'error');
      return;
    }

    if (!_getPrintEnabled()) {
            return;
    }

    var orderId = order['order id'] || order['order_id'] || '';

    // Session-level dedup
    if (orderId && global._kotPrintedOrderIds.has(orderId)) {
            if (_btn) {
        var orig = _btn.textContent;
        _btn.textContent = '✅ Already Printed';
        setTimeout(function() { _btn.textContent = orig; }, 2000);
      }
      return;
    }

    // In-flight lock
    if (global._kotPrintInProgress) {
            return;
    }
    global._kotPrintInProgress = true;

    if (_btn) { _btn.disabled = true; _btn.textContent = '⏳ Printing…'; }

    var content = generateKOTText(order);
    
    if (!content || content.trim() === '') {
      console.error('❌ [printKOT] KOT content empty — aborting.');
      _toast('⚠ KOT content empty — no items in order', 'error');
      global._kotPrintInProgress = false;
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      return;
    }

    if (orderId) global._kotPrintedOrderIds.add(orderId);

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content }),
    })
    .then(function(res) { return res.json(); })
    .then(function() {
            if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_SUCCESS', { job: 'KOT', orderId: orderId });
      if (_btn) {
        _btn.textContent = '✅ KOT Sent!';
        setTimeout(function() { if (_btn && !_btn.disabled) _btn.textContent = '🍳 KOT'; }, 4000);
      }
    })
    .catch(function(err) {
      console.error('❌ [printKOT] Print Agent error:', err);
      if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + err.message, orderId: orderId });
      if (orderId) global._kotPrintedOrderIds.delete(orderId);
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
    })
    .finally(function() {
      global._kotPrintInProgress = false;
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  sendToPrinterKOT(content) — auto-print on placeOrder
  // ═══════════════════════════════════════════════════════════════════
  function sendToPrinterKOT(content) {
    if (global._kotPrintInProgress) {
            return;
    }
    global._kotPrintInProgress = true;

    var plainContent;
    try {
      var order = typeof content === 'string' ? JSON.parse(content) : content;
      plainContent = generateKOTText(order);
    } catch (e) {
      if (typeof content === 'string' && !content.trim().startsWith('<') && !content.trim().startsWith('{')) {
        plainContent = content;
      } else {
        console.error('[sendToPrinterKOT] Could not parse order:', e);
        global._kotPrintInProgress = false;
        return;
      }
    }

    if (!plainContent || plainContent.trim() === '') {
      console.error('[sendToPrinterKOT] KOT content empty — aborting.');
      global._kotPrintInProgress = false;
      return;
    }

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: plainContent }),
    })
    .then(function(res) { return res.json(); })
    .then(function() { })
    .catch(function(err) { console.error('❌ KOT Print error', err); })
    .finally(function() {
      setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
    });
  }

  // Legacy alias
  function sendKOTToPrint(order) {
    var content = generateKOTText(order);
    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content }),
    })
    .then(function(res) { return res.json(); })
    .then(function() { })
    .catch(function(err) { console.error('Print error', err); });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateThermalBill(order) — standalone plain-text bill, 40-char
  //  Phase 7B.BILLING.7: reads BillingConfigManager when available.
  //  Falls back to order-level defaults for Electron-offline safety.
  // ═══════════════════════════════════════════════════════════════════
  function generateThermalBill(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateThermalBill] Invalid order:', order);
      return '';
    }

    // ── Pull live config from BillingConfigManager (Phase 7B.BILLING.7) ──
    var _bcmPs = {};
    var _bcmCfg = {};
    if (typeof BillingConfigManager !== 'undefined') {
      try { _bcmPs  = BillingConfigManager.getPrintSettings() || {}; } catch (_) {}
      try { _bcmCfg = BillingConfigManager.get() || {}; } catch (_) {}
          } else {
          }

    var W      = 40;
    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);
    var thin   = '.'.repeat(W);

    var centre = function(str) {
      str = String(str || '');
      if (str.length >= W) return str.substring(0, W);
      var spaces = Math.floor((W - str.length) / 2);
      return ' '.repeat(spaces) + str;
    };

    var lr = function(left, right) {
      left  = String(left  || '');
      right = String(right || '');
      var total = left.length + right.length;
      if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
      return left + ' '.repeat(W - total) + right;
    };

    var now  = new Date();
    var pad  = function(n) { return String(n).padStart(2, '0'); };
    var date = pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
    var h12  = now.getHours() % 12 || 12;
    var ampm = now.getHours() < 12 ? 'AM' : 'PM';
    var time = pad(h12) + ':' + pad(now.getMinutes()) + ' ' + ampm;

    // ── Identity from BCM ──────────────────────────────────────────────────
    var restaurantName = _bcmPs.restaurantName || _bcmCfg.restaurantName || 'RESTAURANT';
    var address        = _bcmPs.address        || _bcmCfg.location       || '';
    var phone          = _bcmPs.phone          || _bcmCfg.phone          || '';
    var gstNumber      = _bcmPs.gstNumber      || _bcmCfg.gstNumber      || '';
    var fssaiNumber    = _bcmPs.fssai          || _bcmCfg.fssai          || '';
    var footerMsg      = _bcmPs.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F';
    var invoicePrefix  = _bcmPs.invoicePrefix  || _bcmCfg.invoicePrefix  || '';

    // ── Visibility flags ───────────────────────────────────────────────────
    var showGST    = _bcmPs.showGST    !== undefined ? !!_bcmPs.showGST    : true;
    var showPhone  = _bcmPs.showPhone  !== undefined ? !!_bcmPs.showPhone  : true;
    var showFssai  = _bcmPs.showFssai  !== undefined ? !!_bcmPs.showFssai  : false;
    var showFooter = _bcmPs.showFooter !== undefined ? !!_bcmPs.showFooter : true;

    // ── GST calculation (Phase 7B.BILLING.7) ──────────────────────────────
    var gstRate     = parseFloat(_bcmPs.gstRate || _bcmCfg.gstPercent || 0) || 0;
    var taxInclusive = _bcmPs.taxInclusive === true || _bcmCfg.taxMode === 'inclusive';

    var orderId  = order.orderId || order['order id'] || '-';
    var table    = order.table || order['table number'] || '-';
    var payment  = order.payment || 'Cash';
    var custName = order.name || '';
    var totalRaw = parseFloat(order.total || order._precomputedTotal || 0);

    var items = Array.isArray(order.items) && order.items.length ? order.items
      : Array.isArray(order.orderItems) && order.orderItems.length
        ? order.orderItems.map(function(i) { return { name: i.name || i.item_name || '', qty: parseInt(i.qty || i.quantity || 1), price: parseFloat(i.price || 0) }; })
        : [];

    var hasPrices = items.some(function(i) { return (i.price || 0) > 0; });

    // ── Accurate subtotal / GST calculation ────────────────────────────────
    var subtotal, gstAmt, grandTotal;
    var subtotalRaw = hasPrices
      ? items.reduce(function(s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
      : totalRaw;

    if (taxInclusive && gstRate > 0) {
      gstAmt     = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
      subtotal   = parseFloat((subtotalRaw - gstAmt).toFixed(2));
      grandTotal = subtotalRaw;
    } else {
      subtotal   = subtotalRaw;
      gstAmt     = parseFloat(((subtotal * gstRate) / 100).toFixed(2));
      grandTotal = parseFloat((subtotal + gstAmt).toFixed(2));
    }

    // Round-off via BCM if available
    if (typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.applyRoundOff === 'function') {
      grandTotal = BillingConfigManager.applyRoundOff(grandTotal);
    }

    var halfGST = gstRate / 2;

    // ── Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager ──
    //  Priority: ctx.invoiceNumber > ILM lookup > legacy prefix fallback
    var invoiceNum = '';
    var printLabel = order.printLabel || '';

    if (order.invoiceNumber) {
      invoiceNum = order.invoiceNumber;
      if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
        try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
      }
          } else if (orderId && orderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
      try {
        var _ilmInv = InvoiceLifecycleManager.getInvoiceNumber(orderId);
        if (_ilmInv) {
          invoiceNum = _ilmInv;
          if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmInv);
                  }
      } catch (_) {}
    }
    // Legacy fallback
    // CRITICAL: if orderId already IS a formatted bill number (e.g. "BILL-2025-26-0001")
    // do NOT prepend invoicePrefix again — causes BILLBILL-... double prefix.
    if (!invoiceNum) {
      var _tbAlreadyFormatted = invoicePrefix && orderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
      invoiceNum = (invoicePrefix && !_tbAlreadyFormatted) ? invoicePrefix + '-' + orderId : orderId;
          }

    // ── Item rows ──────────────────────────────────────────────────────────
    var itemLines = items.map(function(item) {
      var name = (item.name || item.item_name || '').trim();
      var qty  = item.qty || item.quantity || 1;
      if (hasPrices && item.price > 0) {
        return lr('  ' + qty + 'x ' + name, 'Rs.' + (item.price * qty).toFixed(0));
      }
      return '  ' + qty + 'x ' + name;
    }).join('\n');

    // ── Build receipt ──────────────────────────────────────────────────────
    var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
      ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
        lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
      : null;

    
    return [
      '',
      border,
      centre(restaurantName),
      address                       ? centre(address)                  : null,
      (showPhone && phone)          ? centre('Tel: ' + phone)          : null,
      (showGST && gstNumber)        ? centre('GSTIN: ' + gstNumber)    : null,
      (showFssai && fssaiNumber)    ? centre('FSSAI: ' + fssaiNumber)  : null,
      border,
      centre('** TAX INVOICE **'),
      dashes,
      lr('Invoice: ' + invoiceNum, 'Date: ' + date),
      lr('Time   : ' + time,       'Table: ' + table),
      // Phase 7H.3.A — Order ID + reprint visual
      (orderId && orderId !== '-' && orderId !== invoiceNum)
        ? lr('Order ID: ' + orderId, '')
        : null,
      (printLabel && printLabel !== 'PRINT #1')
        ? (dashes + '\n' + centre('*** ' + printLabel.replace('PRINT ', 'REPRINT ') + ' ***') + '\n' + dashes)
        : (printLabel === 'PRINT #1' ? centre('Print  : PRINT #1') : null),
      custName ? lr('Name   : ' + custName, '') : null,
      dashes,
      hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
      thin,
      itemLines,
      dashes,
      lr('  Subtotal', 'Rs.' + subtotal.toFixed(2)),
      gstLines,
      border,
      lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
      border,
      lr('  Payment:', payment.toUpperCase()),
      '',
      showFooter ? centre(footerMsg) : null,
      '',
      '',
    ].filter(function(l) { return l !== null; }).join('\n');
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printBill(content, btn, logoUrl) — send pre-built bill to agent
  //  Phase 7B.BILLING.7: emits print:started / print:completed / print:failed
  // ═══════════════════════════════════════════════════════════════════
  function printBill(billContent, _triggerBtn, logoUrl) {
    if (!billContent || billContent.trim() === '') {
      console.error('❌ [printBill] billContent is empty — aborting.');
      _toast('⚠ Bill content is empty — cannot print', 'error');
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('print:failed', { error: 'Bill content empty', ts: Date.now() });
      }
      return;
    }

    if (global._printBillInProgress) {
            return;
    }
    global._printBillInProgress = true;

    // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:started
    var _printMeta = { contentLength: billContent.length, hasLogo: !!(logoUrl && logoUrl.length > 0), ts: Date.now() };
    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit('print:started', _printMeta); } catch (_) {}
    }
    
    if (_triggerBtn) { _triggerBtn.disabled = true; _triggerBtn.textContent = '⏳ Printing…'; }

    var _printerName = _getBillPrinter();

    fetch('http://localhost:5001/print/bill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: billContent,
        logoUrl: logoUrl || undefined,
        printerName: _printerName,
      }),
    })
    .then(function(res) { return res.json(); })
    .then(function() {
            // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:completed
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:completed', { printerName: _printerName || 'default', ts: Date.now() }); } catch (_) {}
      }
            if (_triggerBtn) {
        _triggerBtn.textContent = '✅ Printed!';
        setTimeout(function() {
          _triggerBtn.disabled    = false;
          _triggerBtn.textContent = '🧾 Bill';
        }, 3000);
      }
    })
    .catch(function(err) {
      console.error('❌ [printBill] Print Agent error:', err);
      // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:failed
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:failed', { error: err.message, ts: Date.now() }); } catch (_) {}
      }
            if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
    })
    .finally(function() {
      global._printBillInProgress = false;
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateBill(orderData, _btn) — async: fetch settings, build bill
  // ═══════════════════════════════════════════════════════════════════
  async function generateBill(orderData, _btn) {
    try {
      // 1. Fetch billSettings — backend first, BillingConfigManager overlay
      var token = (typeof getAuthToken === 'function') ? getAuthToken() : ((typeof getToken === 'function') ? getToken() : '');
      var bs = {};
      var _backendLoaded = false;
      try {
        var settingsRes = await fetch(_getBackendUrl() + '/api/settings', {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        if (settingsRes.ok) {
          var settingsData = await settingsRes.json();
          bs = settingsData.billSettings || {};
          _backendLoaded = true;
                  }
      } catch (_) { /* non-fatal */ }

      // [PRINT RUNTIME] Phase 7B.BILLING.2 — BillingConfigManager is FINAL authority.
      // BCM always wins for ALL billing fields — backend is only used for
      // restaurant name / address / identity fields not stored in BCM.
      // CRITICAL FIX (Phase 7B.BILLING.8): gstRate and taxInclusive must ALWAYS
      // come from BillingConfigManager, never from backend override.
      // Previously the backend merge could silently zero-out gstRate or flip
      // taxInclusive to false, causing GST to disappear from printed bills.
      if (typeof BillingConfigManager !== 'undefined') {
        var _local = BillingConfigManager.getPrintSettings();
        var _bcmRaw = BillingConfigManager.get();
                if (!_backendLoaded) {
          bs = _local;
                  } else {
          // BCM is authoritative for ALL billing fields.
          // Backend only fills in restaurantName / location if BCM doesn't have them.
          bs = Object.assign({}, bs, {
            // GST — BCM is ALWAYS authoritative, no backend override allowed
            gstNumber    : _local.gstNumber    || bs.gstNumber    || '',
            gstRate      : _local.gstRate,                          // BCM ONLY — never backend
            taxInclusive : _local.taxInclusive,                     // BCM ONLY — never backend
            showGST      : _local.showGST      !== false,           // BCM ONLY
            // Restaurant identity — BCM ALWAYS wins (fixes "royal cafe" bug)
            restaurantName : _local.restaurantName || bs.restaurantName || '',
            location       : _local.location       || bs.location       || '',
            // Identity — BCM first, backend as fallback
            fssai        : _local.fssai        || bs.fssai        || '',
            phone        : _local.phone        || bs.phone        || '',
            invoiceHeader: _local.invoiceHeader || bs.invoiceHeader || '',
            showFssai    : _local.showFssai    !== false,
            showPhone    : _local.showPhone    !== false,
            // Footer — BCM first
            footerMsg    : _local.showFooter !== false ? (_local.footerMsg || bs.footerMsg || 'Thank you! Visit Again 🙏') : '',
            showFooter   : _local.showFooter   !== false,
            // Logo — BCM
            logoUrl      : _local.logoUrl      || '',
            showLogo     : _local.showLogo     === true,
          });
                  }
      } else {
              }

      // 2. Destructure settings
      var restaurantName = bs.restaurantName || 'Restaurant';
      var address        = bs.location       || '';
      var phone          = bs.phone          || '';
      var gstNumber      = bs.gstNumber      || '';
      var fssaiNumber    = bs.fssai          || '';
      var gstRate        = parseFloat(bs.gstRate) || 0;
      var taxInclusive   = bs.taxInclusive   === true;
      var logoUrl        = bs.logoUrl        || '';
      var invoicePrefix  = bs.invoicePrefix  || '';
      var footerMsg      = bs.footerMsg      || 'Thank you! Visit Again 🙏';
      var datetimeFormat = bs.datetimeFormat || 'DD/MM/YYYY hh:mm A';
      var showLogo  = bs.showLogo  !== undefined ? !!bs.showLogo  : false;
      var showGST   = bs.showGST   !== undefined ? !!bs.showGST   : true;
      var showFssai = bs.showFssai !== undefined ? !!bs.showFssai : true;
      var showStaff = bs.showStaff !== undefined ? !!bs.showStaff : false;
      // Phase 7B.BILLING.5 — restored show flags
      var showPhone  = bs.showPhone  !== undefined ? !!bs.showPhone  : true;
      var showFooter = bs.showFooter !== undefined ? !!bs.showFooter : true;

      // 3. Compute totals
      var subtotalRaw = parseFloat(
        orderData._precomputedTotal !== undefined ? orderData._precomputedTotal : orderData.total
      ) || 0;

      // IMPORTANT: gstRate here is a PERCENTAGE value (e.g. 2 means 2%), NOT a fraction.
      // Formula: inclusive → gstAmt = subtotal * rate / (100 + rate)
      //          exclusive → gstAmt = subtotal * rate / 100
      
      var subtotal, gstAmt, grandTotal;
      if (taxInclusive && gstRate > 0) {
        gstAmt     = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
        subtotal   = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal = subtotalRaw;
      } else if (!taxInclusive && gstRate > 0) {
        subtotal   = subtotalRaw;
        gstAmt     = parseFloat(((subtotal * gstRate) / 100).toFixed(2));
        grandTotal = parseFloat((subtotal + gstAmt).toFixed(2));
      } else {
        // GST disabled or rate = 0
        subtotal   = subtotalRaw;
        gstAmt     = 0;
        grandTotal = subtotalRaw;
      }

      
      // 4. Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager
      //  Priority: orderData.invoiceNumber > ILM lookup > legacy prefix fallback
      var rawOrderId = orderData.orderId || '-';
      var invoiceNum = '';
      var printLabel = orderData.printLabel || '';

      if (orderData.invoiceNumber) {
        invoiceNum = orderData.invoiceNumber;
        if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
          try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
        }
              } else if (rawOrderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          var _ilmBillInv = InvoiceLifecycleManager.getInvoiceNumber(rawOrderId);
          if (_ilmBillInv) {
            invoiceNum = _ilmBillInv;
            if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmBillInv);
                      }
        } catch (_) {}
      }
      // Legacy fallback
      // CRITICAL: if rawOrderId already IS a formatted bill number (e.g. "BILL-2025-26-0001"
      // set by counter.js _printFinalBill), do NOT prepend invoicePrefix again.
      if (!invoiceNum) {
        var _alreadyFormatted = invoicePrefix && rawOrderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
        invoiceNum = (invoicePrefix && !_alreadyFormatted) ? invoicePrefix + '-' + rawOrderId : rawOrderId;
              }






      // 5. Date / time
      var now = new Date();
      var pad = function(n) { return String(n).padStart(2, '0'); };
      var monthShort = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][now.getMonth()];
      var dd = pad(now.getDate()), mm = pad(now.getMonth() + 1), yyyy = now.getFullYear();
      var HH = pad(now.getHours()), MI = pad(now.getMinutes());
      var h12 = now.getHours() % 12 || 12, ampm = now.getHours() < 12 ? 'AM' : 'PM';
      var hh = pad(h12);
      var formattedDateTime = datetimeFormat
        .replace('DD', dd).replace('MM', mm).replace('YYYY', yyyy)
        .replace('MMM', monthShort)
        .replace('HH', HH).replace('mm', MI)
        .replace('hh', hh).replace('A', ampm);

      // 6. Staff
      var staffName = '';
      if (showStaff) {
        try {
          var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
          if (u && (u.email || u.userId)) staffName = u.userId || u.email || '';
        } catch (_) {}
      }

      // 7. Item rows
      var hasPrices = orderData.items.some(function(i) { return i.price > 0; });
      var W      = 40;
      var border = '='.repeat(W);
      var dashes = '-'.repeat(W);

      var centre = function(str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var p = Math.floor((W - str.length) / 2);
        return ' '.repeat(p) + str;
      };
      var lr = function(left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      var halfGST = gstRate / 2;
      var itemLines = orderData.items.map(function(item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name    = item.name + sizeTag;
        var qtyStr  = item.qty + 'x';
        if (hasPrices) {
          var lineTotal = (item.price * item.qty).toFixed(2);
          return lr('  ' + qtyStr + ' ' + name, 'Rs.' + lineTotal);
        }
        return '  ' + qtyStr + ' ' + name;
      }).join('\n');

      // 8. Build receipt
      var lines = [
        '',
        border,
        centre(restaurantName),
        address   ? centre(address)                    : null,
        (showPhone && phone)     ? centre('Tel: ' + phone)            : null,
        (showGST && gstNumber)   ? centre('GSTIN: ' + gstNumber)  : null,
        (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber) : null,
        border,
        centre('** TAX INVOICE **'),
        dashes,
        lr('Invoice : ' + invoiceNum, formattedDateTime.split(' ')[0]),
        lr('Time    : ' + (formattedDateTime.split(' ').slice(1).join(' ') || '—'), 'Table: ' + (orderData.table || '-')),
        // Phase 7H.3.A — Order ID + reprint visual
        (rawOrderId && rawOrderId !== '-' && rawOrderId !== invoiceNum)
          ? lr('Order ID: ' + rawOrderId, '')
          : null,
        (printLabel && printLabel !== 'PRINT #1')
          ? (dashes + '\n' + centre('*** ' + printLabel.replace('PRINT', 'REPRINT') + ' ***') + '\n' + dashes)
          : (printLabel === 'PRINT #1' ? centre('Print: PRINT #1') : null),
        orderData.name ? lr('Customer: ' + orderData.name, '') : null,
        (showStaff && staffName) ? lr('Staff   : ' + staffName, '') : null,
        dashes,
        hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
        itemLines,
        dashes,
        lr('  Subtotal', 'Rs.' + subtotal.toFixed(2)),
        (showGST && gstRate > 0 && gstAmt > 0)
          ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
            lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
          : null,
        border,
        lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,
        lr('  Payment', orderData.payment || 'Cash'),
        '',
        showFooter ? centre(footerMsg) : null,
        '',
        '',
      ].filter(function(l) { return l !== null; }).join('\n');

      // 9. Guards
      if (!_getPrintEnabled()) { return; }
            if (!lines || lines.trim() === '') {
        _toast('⚠ Bill content is empty — check order data', 'error');
        if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
        return;
      }

            
      // [PRINT RENDER] Phase 7B.BILLING.7 — emit print:rendered (content built, about to send)
      if (typeof eventBus !== 'undefined') {
        try {
          eventBus.emit('print:rendered', {
            billNumber:    orderData.orderId || orderData.billNumber || '-',
            contentLength: lines.length,
            showLogo:      showLogo,
            showGST:       showGST,
            gstRate:       gstRate,
            taxMode:       taxInclusive ? 'inclusive' : 'exclusive',
            ts:            Date.now(),
          });
        } catch (_) {}
      }
      
      printBill(lines, _btn, showLogo ? logoUrl : '');

    } catch (err) {
      console.error('[generateBill] error:', err);
      throw err;
    }
  }

  // ─── Expose on window ─────────────────────────────────────────────────────
  global.generateKOTText    = generateKOTText;
  global.generateKOT        = generateKOT;
  global.printKOT           = printKOT;
  global.sendToPrinterKOT   = sendToPrinterKOT;
  global.sendKOTToPrint     = sendKOTToPrint;
  global.generateThermalBill = generateThermalBill;
  global.printBill          = printBill;
  global.generateBill       = generateBill;

  // [BILLING CLEANUP] Phase 7B.BILLING.1:
  // Save shared references under _ph* names BEFORE dashboard.js loads.
  // dashboard.js stubs delegate to these so clobbering window.generateBill /
  // window.printBill with stubs does not lose the real implementation.
  global._phGenerateBill = generateBill;
  global._phPrintBill    = printBill;
  
  // ── Phase 7B.BILLING.3 + 7B.BILLING.4: Live print config sync ───────────────
  // generateBill() already calls BillingConfigManager.getPrintSettings() on
  // every invocation so no cached state needs invalidating.
  // Phase 7B.BILLING.4 extends this with granular billing:print_runtime_updated
  // and billing:gst_runtime_updated listeners for explicit runtime logging and
  // future extension hooks (e.g. invalidating a print queue, offline job refresh).
  (function _wirePrintConfigSync() {
    function _hook() {
      if (typeof global.eventBus === 'undefined') return;
      // Prevent duplicate registration
      if (global._printHelpersBillingHooked) return;
      global._printHelpersBillingHooked = true;

      // Phase 7B.BILLING.3 — legacy config_updated (emitted by older BCM versions)
      global.eventBus.on('billing:config_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || (envelope && envelope.config) || {};
                // generateBill() reads BCM fresh on every call — no invalidation needed.
      });

      global.eventBus.on('billing:gst_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || {};
              });

      // Phase 7B.BILLING.4 — granular runtime events (emitted by BillingModule.save())
      global.eventBus.on('billing:gst_runtime_updated', function (payload) {
        if (!payload) return;
                // No manual cache to bust — generateBill() calls BillingConfigManager.getPrintSettings() fresh.
      });

      global.eventBus.on('billing:print_runtime_updated', function (payload) {
        if (!payload) return;
                // If there is a pending offline queue job, it will pick up fresh config on retry.
        // Offline queue retry is Phase 7G.5 — stubs exist in thermal-print-runtime.js.
      });

      global.eventBus.on('billing:invoice_runtime_updated', function (payload) {
        if (!payload) return;
                // generateKOTText() reads order.orderId directly — KOT prefix is in BCM.
        // Next bill/KOT build will use the new prefix via BillingConfigManager.
      });

      global.eventBus.on('billing:runtime_connected', function (payload) {
              });

          }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _hook);
    } else {
      setTimeout(_hook, 0);  // defer so eventBus is guaranteed loaded
    }
  })();
  // ── End Phase 7B.BILLING.3 + 7B.BILLING.4 ───────────────────────────────────

  
}(window));

/* ── notify.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/notify.js — TableFlow Centralized Notification Manager
//  Phase 6C.1 — Frontend Foundation
//
//  Depends on: shared/eventbus.js  (must load first)
//
//  Architecture:
//    eventBus.emit('PRINTER_ERROR') →
//      NotifyManager listens →
//        TFToast.show()  +  TFSound.play()  +  TFLog.record()
//
//  Three sub-systems exposed on window:
//    TFToast   — visual stacked toast notifications
//    TFSound   — lightweight Web Audio + URL sound alerts
//    TFLog     — in-memory structured event log (queryable)
//    notify    — convenience wrapper: notify.success/error/warning/info()
//
//  Design rules:
//    • Zero business logic — presentation + audio + logging only
//    • Works on dashboard, kitchen, intelligence pages without modification
//    • Gracefully degrades when eventbus.js not loaded (direct call still works)
//    • No external dependencies beyond browser Web Audio API
//    • All console output prefixed for easy filtering: [Toast] [Sound] [Notify]
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── 1. TOAST SYSTEM ──────────────────────────────────────────────────────
  // Stacked, auto-dismissing, animated toast notifications.
  // Renders its own container into <body> on first use.

  var TFToast = (function () {
    var _container = null;
    var _queue     = [];
    var _MAX       = 5;          // max toasts visible at once
    var _DEFAULT_DURATION = 4000; // ms

    var _ICONS = {
      success: '✦',
      error:   '✖',
      warning: '⚑',
      info:    '◈',
    };

    // Per-type design tokens — color, accent glow, left-bar colour
    var _THEME = {
      success: { accent: '#00ffb4', glow: 'rgba(0,255,180,0.20)', bar: '#00ffb4', iconBg: 'rgba(0,255,180,0.12)', iconColor: '#00ffb4' },
      error:   { accent: '#ff4d6d', glow: 'rgba(255,77,109,0.20)', bar: '#ff4d6d', iconBg: 'rgba(255,77,109,0.12)', iconColor: '#ff4d6d' },
      warning: { accent: '#ffbe0b', glow: 'rgba(255,190,11,0.20)', bar: '#ffbe0b', iconBg: 'rgba(255,190,11,0.12)', iconColor: '#ffbe0b' },
      info:    { accent: '#7b8cff', glow: 'rgba(123,140,255,0.20)', bar: '#7b8cff', iconBg: 'rgba(123,140,255,0.12)', iconColor: '#7b8cff' },
    };

    // Inject container + keyframe CSS once
    function _ensureContainer() {
      if (_container) return;

      if (!document.getElementById('tf-toast-style')) {
        var style = document.createElement('style');
        style.id = 'tf-toast-style';
        style.textContent = [
          /* ── Keyframes ── */
          '@keyframes tf-slide-in{',
          '  from{transform:translateX(calc(100% + 24px));opacity:0;filter:blur(4px)}',
          '  to{transform:translateX(0);opacity:1;filter:blur(0)}',
          '}',
          '@keyframes tf-fade-out{',
          '  from{transform:translateX(0);opacity:1;filter:blur(0)}',
          '  to{transform:translateX(calc(100% + 24px));opacity:0;filter:blur(4px)}',
          '}',
          '@keyframes tf-progress{from{width:100%}to{width:0%}}',
          '@keyframes tf-glow-pulse{',
          '  0%,100%{box-shadow:0 0 0 0 var(--tf-glow),0 16px 40px rgba(0,0,0,0.55)}',
          '  50%{box-shadow:0 0 18px 2px var(--tf-glow),0 16px 40px rgba(0,0,0,0.55)}',
          '}',

          /* ── Container ── */
          '.tf-toast-container{',
          '  position:fixed;',
          '  top:20px;',
          '  right:20px;',
          '  z-index:999999;',
          '  display:flex;',
          '  flex-direction:column;',
          '  gap:12px;',
          '  pointer-events:none;',
          '  width:360px;',
          '  max-width:calc(100vw - 32px);',
          '}',

          /* ── Toast card ── */
          '.tf-toast{',
          '  position:relative;',
          '  display:flex;',
          '  align-items:flex-start;',
          '  gap:12px;',
          '  padding:14px 14px 18px 0;',
          '  border-radius:16px;',
          '  background:rgba(10,11,22,0.93);',
          '  border:1px solid var(--tf-accent-dim,rgba(0,255,180,0.18));',
          '  border-left:3px solid var(--tf-bar,#00ffb4);',
          '  backdrop-filter:blur(28px) saturate(1.8);',
          '  -webkit-backdrop-filter:blur(28px) saturate(1.8);',
          '  box-shadow:',
          '    0 0 0 0 var(--tf-glow),',
          '    0 16px 40px rgba(0,0,0,0.55),',
          '    inset 0 1px 0 rgba(255,255,255,0.04);',
          '  pointer-events:all;',
          '  cursor:pointer;',
          '  overflow:hidden;',
          '  font-family:"Plus Jakarta Sans",system-ui,sans-serif;',
          '  animation:tf-slide-in 0.32s cubic-bezier(0.22,1,0.36,1) both,',
          '            tf-glow-pulse 2.8s ease-in-out 0.4s infinite;',
          '}',
          '.tf-toast.tf-dismissing{',
          '  animation:tf-fade-out 0.26s cubic-bezier(0.55,0,1,0.45) forwards;',
          '  pointer-events:none;',
          '}',

          /* ── Accent left pip (visual reinforcement) ── */
          '.tf-toast::before{',
          '  content:"";',
          '  position:absolute;',
          '  left:0;top:20%;bottom:20%;',
          '  width:3px;',
          '  background:var(--tf-bar,#00ffb4);',
          '  border-radius:0 3px 3px 0;',
          '  filter:blur(1px);',
          '  opacity:0.7;',
          '}',

          /* ── Progress bar (auto-dismiss timer) ── */
          '.tf-toast-progress{',
          '  position:absolute;',
          '  bottom:0;left:0;right:0;',
          '  height:2px;',
          '  background:var(--tf-bar,#00ffb4);',
          '  opacity:0.5;',
          '  transform-origin:left;',
          '  border-radius:0 0 16px 16px;',
          '}',

          /* ── Icon bubble ── */
          '.tf-toast-icon-wrap{',
          '  display:flex;',
          '  align-items:center;',
          '  justify-content:center;',
          '  width:36px;',
          '  height:36px;',
          '  border-radius:10px;',
          '  background:var(--tf-icon-bg,rgba(0,255,180,0.12));',
          '  border:1px solid var(--tf-accent-dim,rgba(0,255,180,0.18));',
          '  flex-shrink:0;',
          '  margin-left:14px;',
          '  margin-top:1px;',
          '}',
          '.tf-toast-icon{',
          '  font-size:15px;',
          '  line-height:1;',
          '  color:var(--tf-icon-color,#00ffb4);',
          '  font-style:normal;',
          '}',

          /* ── Body ── */
          '.tf-toast-body{flex:1;min-width:0;padding-right:4px}',
          '.tf-toast-title{',
          '  font-size:13px;',
          '  font-weight:700;',
          '  color:#ffffff;',
          '  line-height:1.35;',
          '  letter-spacing:0.1px;',
          '}',
          '.tf-toast-msg{',
          '  font-size:12px;',
          '  color:rgba(255,255,255,0.62);',
          '  margin-top:3px;',
          '  line-height:1.5;',
          '  word-break:break-word;',
          '}',
          '.tf-toast-time{',
          '  font-size:10px;',
          '  color:rgba(255,255,255,0.28);',
          '  margin-top:5px;',
          '  font-family:"JetBrains Mono",monospace;',
          '  letter-spacing:0.3px;',
          '}',

          /* ── Close button ── */
          '.tf-toast-close{',
          '  font-size:13px;',
          '  color:rgba(255,255,255,0.30);',
          '  background:none;',
          '  border:none;',
          '  cursor:pointer;',
          '  padding:4px 6px;',
          '  line-height:1;',
          '  flex-shrink:0;',
          '  margin-top:-1px;',
          '  margin-right:8px;',
          '  border-radius:6px;',
          '  transition:color 0.18s,background 0.18s;',
          '}',
          '.tf-toast-close:hover{',
          '  color:#ffffff;',
          '  background:rgba(255,255,255,0.08);',
          '}',

          /* ── Mobile ── */
          '@media(max-width:480px){',
          '  .tf-toast-container{',
          '    top:auto;',
          '    bottom:16px;',
          '    right:12px;',
          '    left:12px;',
          '    width:auto;',
          '    max-width:100%;',
          '  }',
          '  @keyframes tf-slide-in{',
          '    from{transform:translateY(calc(100% + 16px));opacity:0;filter:blur(4px)}',
          '    to{transform:translateY(0);opacity:1;filter:blur(0)}',
          '  }',
          '  @keyframes tf-fade-out{',
          '    from{transform:translateY(0);opacity:1}',
          '    to{transform:translateY(calc(100% + 16px));opacity:0}',
          '  }',
          '}',
        ].join('');
        document.head.appendChild(style);
      }

      _container = document.createElement('div');
      _container.className = 'tf-toast-container';
      _container.setAttribute('aria-live', 'polite');
      _container.setAttribute('role', 'region');
      _container.setAttribute('aria-label', 'Notifications');
      document.body.appendChild(_container);
          }

    // Format a timestamp as HH:MM:SS
    function _fmtTime(d) {
      return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    // Dismiss (animate out then remove)
    function _dismiss(el) {
      if (el.dataset.dismissed) return;
      el.dataset.dismissed = '1';
      el.classList.add('tf-dismissing');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 240);
    }

    /**
     * Show a toast notification.
     * @param {object} opts
     * @param {string}  opts.type     — 'success'|'error'|'warning'|'info'
     * @param {string}  opts.title    — bold heading
     * @param {string}  [opts.message]— optional body text
     * @param {number}  [opts.duration] — ms before auto-dismiss (0 = never)
     */
    function show(opts) {
      opts = opts || {};
      var type     = opts.type     || 'info';
      var title    = opts.title    || '';
      var message  = opts.message  || '';
      var duration = (opts.duration !== undefined) ? opts.duration : _DEFAULT_DURATION;
      var theme    = _THEME[type]  || _THEME.info;
      var icon     = _ICONS[type]  || _ICONS.info;
      var now      = new Date();

      _ensureContainer();

      // Trim queue if at max
      var existing = _container.querySelectorAll('.tf-toast:not(.tf-dismissing)');
      if (existing.length >= _MAX) {
        _dismiss(existing[0]);
      }

      var toast = document.createElement('div');
      toast.className = 'tf-toast';
      // Apply per-type CSS custom properties
      toast.style.setProperty('--tf-bar',        theme.bar);
      toast.style.setProperty('--tf-glow',       theme.glow);
      toast.style.setProperty('--tf-accent-dim', theme.glow);
      toast.style.setProperty('--tf-icon-bg',    theme.iconBg);
      toast.style.setProperty('--tf-icon-color', theme.iconColor);

      toast.innerHTML = [
        '<div class="tf-toast-icon-wrap">',
          '<span class="tf-toast-icon">' + icon + '</span>',
        '</div>',
        '<div class="tf-toast-body">',
          '<div class="tf-toast-title">' + _esc(title) + '</div>',
          message ? '<div class="tf-toast-msg">' + _esc(message) + '</div>' : '',
          '<div class="tf-toast-time">' + _fmtTime(now) + '</div>',
        '</div>',
        '<button class="tf-toast-close" aria-label="Close">✕</button>',
        // Progress bar (only when auto-dismiss is active)
        duration > 0
          ? '<div class="tf-toast-progress" style="animation:tf-progress ' + duration + 'ms linear forwards"></div>'
          : '',
      ].join('');

      // Dismiss on click anywhere on toast
      toast.addEventListener('click', function () { _dismiss(toast); });

      _container.appendChild(toast);
      
      if (duration > 0) {
        setTimeout(function () { _dismiss(toast); }, duration);
      }
    }

    // HTML entity escaper
    function _esc(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    return { show: show };
  }());


  // ─── 2. SOUND SYSTEM ──────────────────────────────────────────────────────
  // Uses Web Audio API for synthesized tones (zero network requests).
  // Falls back to HTMLAudio URLs for kitchen compatibility.

  var TFSound = (function () {
    var _ctx      = null;
    var _muted    = false;
    var _unlocked = false;  // true after first user gesture unlocks AudioContext

    // ── Unlock AudioContext on first user gesture ──────────────────────────
    // Chrome/Edge autoplay policy: AudioContext created before a user gesture
    // starts in 'suspended' state and logs a warning. Fix: create the context
    // lazily on first interaction, then keep it alive for the session.
    function _unlockAudio() {
      if (_unlocked) return;
      _unlocked = true;
      // Remove listeners — only need to run once
      document.removeEventListener('click',      _unlockAudio, true);
      document.removeEventListener('touchstart', _unlockAudio, true);
      document.removeEventListener('keydown',    _unlockAudio, true);
      // If context already exists and is suspended, resume it
      if (_ctx && _ctx.state === 'suspended') {
        _ctx.resume().catch(function () {});
      }
    }
    document.addEventListener('click',      _unlockAudio, true);
    document.addEventListener('touchstart', _unlockAudio, true);
    document.addEventListener('keydown',    _unlockAudio, true);

    // Sound profile definitions: [frequency_hz, duration_sec, type]
    var _PROFILES = {
      ORDER_CREATED:   [[880, 0.08, 'sine'], [0, 0.05], [1100, 0.1, 'sine']],
      ORDER_PREPARED:  [[660, 0.06, 'sine'], [880, 0.06, 'sine'], [1100, 0.12, 'sine']],
      ORDER_CANCELLED: [[440, 0.15, 'sawtooth']],
      PAYMENT_SUCCESS: [[880, 0.07, 'sine'], [0, 0.03], [1100, 0.07, 'sine'], [0, 0.03], [1320, 0.1, 'sine']],
      PAYMENT_FAILURE: [[300, 0.2, 'sawtooth'], [0, 0.05], [250, 0.2, 'sawtooth']],
      PRINTER_ERROR:   [[350, 0.1, 'square'], [0, 0.08], [350, 0.1, 'square'], [0, 0.08], [350, 0.1, 'square']],
      PRINTER_SUCCESS: [[660, 0.08, 'sine'], [880, 0.1, 'sine']],
      SYNC_FAILURE:    [[440, 0.1, 'triangle'], [0, 0.05], [380, 0.15, 'triangle']],
      SYNC_OFFLINE:    [[300, 0.2, 'triangle']],
      KDS_NEW_ORDER:   [[880, 0.08, 'sine'], [0, 0.04], [1100, 0.08, 'sine']],
      KDS_ORDER_LATE:  [[350, 0.1, 'square'], [0, 0.06], [350, 0.1, 'square'], [0, 0.06], [500, 0.12, 'square']],
      warning:         [[440, 0.1, 'triangle'], [0, 0.05], [440, 0.1, 'triangle']],
      error:           [[300, 0.15, 'sawtooth'], [0, 0.05], [280, 0.15, 'sawtooth']],
      success:         [[880, 0.08, 'sine'], [1100, 0.12, 'sine']],
      info:            [[660, 0.08, 'sine']],
    };

    function _getCtx() {
      // Do not create AudioContext before user gesture — browser will warn and
      // the context starts suspended anyway. Wait until _unlocked = true.
      if (!_unlocked) return null;
      if (_ctx) return _ctx;
      try {
        _ctx = new (global.AudioContext || global.webkitAudioContext)();
      } catch (e) {
        console.warn('[Sound] Web Audio API not available:', e.message);
        _ctx = null;
      }
      return _ctx;
    }

    /**
     * Play a named sound profile.
     * @param {string} profileName — key in _PROFILES or a TF_EVENTS event name
     */
    function play(profileName) {
      if (_muted) {
        console.log('[Sound] Muted — skipping play("' + profileName + '")');
        return;
      }

      var ctx = _getCtx();
      if (!ctx) return;  // no context yet (pre-gesture) — sound silently skipped

      // Resume if suspended (e.g. tab was backgrounded)
      if (ctx.state === 'suspended') {
        ctx.resume().catch(function () {});
      }

      var profile = _PROFILES[profileName];
      if (!profile) {
        console.warn('[Sound] Unknown profile "' + profileName + '" — using "info" fallback');
        profile = _PROFILES.info;
      }

      console.log('[Sound] Playing "' + profileName + '"');

      var time = ctx.currentTime;
      profile.forEach(function (step) {
        var freq = step[0], dur = step[1], waveType = step[2] || 'sine';
        if (freq === 0) { time += dur; return; } // silence gap

        try {
          var osc  = ctx.createOscillator();
          var gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);

          osc.type      = waveType;
          osc.frequency.setValueAtTime(freq, time);

          gain.gain.setValueAtTime(0.001, time);
          gain.gain.exponentialRampToValueAtTime(0.22, time + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.001, time + dur);

          osc.start(time);
          osc.stop(time + dur + 0.01);
        } catch (e) {
          console.warn('[Sound] Oscillator error:', e.message);
        }

        time += dur;
      });
    }

    /** Mute all sounds. */
    function mute()   { _muted = true;  console.log('[Sound] Muted.'); }
    /** Unmute sounds. */
    function unmute() { _muted = false; console.log('[Sound] Unmuted.'); }
    /** Toggle mute state. @returns {boolean} new muted state */
    function toggle() { if (_muted) unmute(); else mute(); return _muted; }
    /** @returns {boolean} */
    function isMuted() { return _muted; }

    return { play: play, mute: mute, unmute: unmute, toggle: toggle, isMuted: isMuted };
  }());


  // ─── 3. CENTRALIZED LOG ──────────────────────────────────────────────────
  // In-memory ring buffer of recent events. Queryable. Never persisted.

  var TFLog = (function () {
    var _records = [];
    var _MAX_RECORDS = 200;

    /**
     * Record a log entry.
     * @param {string} source  — subsystem tag e.g. 'EventBus', 'Toast', 'Sound'
     * @param {string} level   — 'info'|'success'|'warning'|'error'
     * @param {string} message
     * @param {*}      [data]
     */
    function record(source, level, message, data) {
      var entry = {
        ts:      new Date().toISOString(),
        source:  source,
        level:   level,
        message: message,
        data:    data !== undefined ? data : null,
      };
      _records.push(entry);
      if (_records.length > _MAX_RECORDS) _records.shift();

      var prefix = '[' + source + ']';
      var msg    = prefix + ' ' + message;
      if (level === 'error')   console.error('[Notify]' + msg, data !== undefined ? data : '');
      else if (level === 'warning') console.warn('[Notify]' + msg, data !== undefined ? data : '');
      else                     console.log('[Notify]'  + msg, data !== undefined ? data : '');
    }

    /**
     * Return all log records, optionally filtered.
     * @param {object} [filter] — { level?, source? }
     * @returns {Array}
     */
    function get(filter) {
      if (!filter) return _records.slice();
      return _records.filter(function (r) {
        if (filter.level  && r.level  !== filter.level)  return false;
        if (filter.source && r.source !== filter.source) return false;
        return true;
      });
    }

    /** Clear all records. */
    function clear() { _records = []; }

    return { record: record, get: get, clear: clear };
  }());


  // ─── 4. NOTIFICATION MANAGER ──────────────────────────────────────────────
  // Wires eventBus events to Toast + Sound + Log.
  // Also exposes a direct notify.success/error/warning/info() API.

  var notify = (function () {

    /**
     * Core notification dispatcher.
     * @param {string} type    — 'success'|'error'|'warning'|'info'
     * @param {string} title
     * @param {string} [message]
     * @param {object} [opts]  — { sound?, duration?, data? }
     */
    function _dispatch(type, title, message, opts) {
      opts = opts || {};

      // 1. Log
      TFLog.record('Notify', type, title + (message ? ': ' + message : ''), opts.data);

      // 2. Toast
      TFToast.show({
        type:     type,
        title:    title,
        message:  message || '',
        duration: opts.duration,
      });

      // 3. Sound (use override profile or fall back to severity type)
      var soundProfile = opts.sound !== undefined ? opts.sound : type;
      if (soundProfile) TFSound.play(soundProfile);
    }

    function success(title, message, opts) { _dispatch('success', title, message, opts); }
    function error(title, message, opts)   { _dispatch('error',   title, message, opts); }
    function warning(title, message, opts) { _dispatch('warning', title, message, opts); }
    function info(title, message, opts)    { _dispatch('info',    title, message, opts); }

    return { success: success, error: error, warning: warning, info: info, _dispatch: _dispatch };
  }());


  // ─── 5. EVENT BUS → NOTIFICATION WIRING ──────────────────────────────────
  // Each TF_EVENTS entry maps to a notification.
  // This is the ONLY place that binds UI effects to event names.
  // Future code: just eventBus.emit('PRINTER_ERROR') — no other changes needed.

  function _wireEventBus() {
    if (typeof global.eventBus === 'undefined') {
      console.warn('[Notify] eventbus.js not loaded — event-driven notifications disabled. Direct notify.* calls still work.');
      return;
    }

    var bus    = global.eventBus;
    var EV     = global.TF_EVENTS || {};

    // ── Order events ────────────────────────────────────────────────────────
    bus.on(EV.ORDER_CREATED || 'ORDER_CREATED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success('New Order' + id, payload && payload.table ? 'Table ' + payload.table : undefined, { sound: 'ORDER_CREATED', data: payload });
    });

    bus.on(EV.ORDER_UPDATED || 'ORDER_UPDATED', function (payload) {
      notify.info('Order Updated', payload && payload.status ? 'Status → ' + payload.status : undefined, { sound: false, data: payload });
    });

    bus.on(EV.ORDER_PREPARED || 'ORDER_PREPARED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success('Order Prepared' + id, 'Ready for pickup / serving', { sound: 'ORDER_PREPARED', data: payload });
    });

    bus.on(EV.ORDER_CANCELLED || 'ORDER_CANCELLED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.warning('Order Cancelled' + id, undefined, { sound: 'ORDER_CANCELLED', data: payload });
    });

    // ── Payment events ───────────────────────────────────────────────────────
    bus.on(EV.PAYMENT_SUCCESS || 'PAYMENT_SUCCESS', function (payload) {
      var amt = (payload && payload.amount) ? '₹' + payload.amount : undefined;
      notify.success('Payment Received', amt, { sound: 'PAYMENT_SUCCESS', data: payload });
    });

    bus.on(EV.PAYMENT_FAILURE || 'PAYMENT_FAILURE', function (payload) {
      notify.error('Payment Failed', payload && payload.reason ? payload.reason : 'Please retry or use cash.', { sound: 'PAYMENT_FAILURE', data: payload });
    });

    // ── Printer events ───────────────────────────────────────────────────────
    bus.on(EV.PRINTER_ERROR || 'PRINTER_ERROR', function (payload) {
      notify.error('Printer Error', payload && payload.message ? payload.message : 'Check printer connection.', { sound: 'PRINTER_ERROR', duration: 8000, data: payload });
    });

    bus.on(EV.PRINTER_SUCCESS || 'PRINTER_SUCCESS', function (payload) {
      notify.success('Print Successful', payload && payload.job ? payload.job : undefined, { sound: 'PRINTER_SUCCESS', data: payload });
    });

    // ── Sync / connectivity events ───────────────────────────────────────────
    bus.on(EV.SYNC_SUCCESS || 'SYNC_SUCCESS', function (payload) {
      notify.success('Synced', undefined, { sound: false, duration: 2000, data: payload });
    });

    bus.on(EV.SYNC_FAILURE || 'SYNC_FAILURE', function (payload) {
      notify.error('Sync Failed', payload && payload.reason ? payload.reason : 'Check your connection.', { sound: 'SYNC_FAILURE', data: payload });
    });

    bus.on(EV.SYNC_OFFLINE || 'SYNC_OFFLINE', function (payload) {
      notify.warning('Working Offline', 'Changes will sync when connection returns.', { sound: 'SYNC_OFFLINE', data: payload });
    });

    // ── Config / session events ──────────────────────────────────────────────
    bus.on(EV.CONFIG_UPDATED || 'CONFIG_UPDATED', function (payload) {
      notify.info('Settings Updated', 'Configuration synced from server.', { sound: false, data: payload });
    });

    bus.on(EV.SESSION_EXPIRED || 'SESSION_EXPIRED', function (payload) {
      notify.error('Session Expired', 'Please log in again.', { sound: 'error', duration: 0, data: payload });
    });

    // ── Kitchen Display events ───────────────────────────────────────────────
    bus.on(EV.KDS_NEW_ORDER || 'KDS_NEW_ORDER', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.info('New KDS Order' + id, undefined, { sound: 'KDS_NEW_ORDER', duration: 3000, data: payload });
    });

    bus.on(EV.KDS_ORDER_LATE || 'KDS_ORDER_LATE', function (payload) {
      var id   = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      var mins = (payload && payload.minutes) ? payload.minutes + ' min late' : undefined;
      notify.warning('Order Overdue' + id, mins, { sound: 'KDS_ORDER_LATE', duration: 6000, data: payload });
    });

    // ── Phase 7E.5.3: Kitchen Action Push Notifications ────────────────────
    // These events are emitted by kitchen.js when the chef transitions orders.
    // notify.js is the global handler; page-specific UI (badges, card flash) is
    // handled by table.js and counter.js which listen independently.
    //
    // Dedup guard: tracks last-notified key per event type so rapid re-emits
    // (e.g. BroadcastChannel echo arriving while same-tab handler fires) don't
    // stack duplicate toasts. Key = event + orderId; TTL = 3 s.
    var _kNotifSeen = {};
    function _kNotifGuard(evt, orderId) {
      var key = evt + ':' + (orderId || 'x');
      var now = Date.now();
      if (_kNotifSeen[key] && now - _kNotifSeen[key] < 3000) return true; // duplicate
      _kNotifSeen[key] = now;
      return false;
    }

    bus.on('KITCHEN_PREPARING', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_PREPARING', payload.orderId)) return;
      // This is an operational event for kitchen/counter staff — contextual only.
      // Notify listeners on counter (kitchen source only, don't re-show on kitchen itself)
      var tbl  = payload.tableId ? 'Table ' + payload.tableId : (payload.source || '');
      var id   = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.info(
        '🍳 Preparing' + id,
        tbl ? tbl + ' — cooking started' : 'Cooking started',
        { sound: 'info', duration: 3500, data: payload }
      );
    });

    bus.on('KITCHEN_READY', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_READY', payload.orderId)) return;
      var tbl = payload.tableId ? 'Table ' + payload.tableId : '';
      var id  = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success(
        '✅ Ready' + (tbl ? ' — ' + tbl : '') + id,
        tbl ? tbl + ' order ready for service' : 'Order ready for service',
        { sound: 'ORDER_PREPARED', duration: 5000, data: payload }
      );
    });

    bus.on('KITCHEN_DELAY_ALERT', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_DELAY_ALERT', payload.orderId)) return;
      var tbl  = payload.tableId ? 'Table ' + payload.tableId : '';
      var id   = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      var mins = payload.minutes ? payload.minutes + ' min overdue' : 'Delayed';
      notify.warning(
        '⏱ Delay Alert' + id,
        (tbl ? tbl + ' — ' : '') + mins,
        { sound: 'KDS_ORDER_LATE', duration: 7000, data: payload }
      );
    });
    // ── End Phase 7E.5.3 ───────────────────────────────────────────────────

    console.log('[Notify] ✅ Event bus wiring complete — all TF_EVENTS mapped.');
  }

  // Wire immediately if eventBus is already on window.
  // Also hooks into DOMContentLoaded in case scripts load out of order.
  if (typeof global.eventBus !== 'undefined') {
    _wireEventBus();
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      if (typeof global.eventBus !== 'undefined') {
        _wireEventBus();
      } else {
        console.warn('[Notify] eventbus.js still not found after DOMContentLoaded. Load eventbus.js before notify.js.');
      }
    });
  }

  // ─── Expose on window ─────────────────────────────────────────────────────
  global.TFToast = TFToast;
  global.TFSound = TFSound;
  global.TFLog   = TFLog;
  global.notify  = notify;

  console.log('[Notify] ✅ Notification manager ready (TFToast, TFSound, TFLog, notify).');

}(window));

/* ── billing-config-manager.js ── */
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

/* ── print-constants.js ── */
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


/* ── width-profiles.js ── */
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

/* ── printer-config.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/printer-config.js
//  TableFlow Native POS Printing — Phase 6: Printer Settings Authority
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Centralized printer configuration authority.
//  Single source of truth for printer role assignments (bill/kot/receipt/counter).
//  Loads from and saves to MongoDB via /api/settings.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Load config from /api/settings (MongoDB authority)
//  ✅ Save config to /api/settings (MongoDB authority)
//  ✅ Validate config (printer must exist in discovered list, or empty)
//  ✅ Resolve printer by role (getBillPrinter, getKOTPrinter, etc.)
//  ✅ In-memory cache for fast synchronous reads
//  ✅ Never crashes UI — all errors caught and logged
//
//  AUTHORITY HIERARCHY
//  ─────────────────────────────────────────────────────────────────────────
//  MongoDB (via /api/settings)
//    ↓  loaded by loadFromAPI()
//  In-memory _config (this module)
//    ↓  read by getBillPrinter() / getKOTPrinter() / etc.
//  PrintService (Phase 7+)
//    ↓  passes printerName to window.printerAPI
//  PrinterEngine
//
//  DOES NOT:
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ Print bills or KOTs
//  ✘ Manage the print queue
//  ✘ Dispatch print jobs
//  ✘ Use localStorage as primary authority
//  ✘ Modify print-helpers.js, ThermalPrintRuntime, or billing logic
//
//  PHASE 7 READINESS
//  ─────────────────────────────────────────────────────────────────────────
//  PrintService.printBill()  → PrinterConfig.getBillPrinter()
//  PrintService.printKOT()   → PrinterConfig.getKOTPrinter()
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.PrinterConfig && global.PrinterConfig._phase === '15') {
    console.log('[PrinterConfig] Already loaded (Phase 15) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIGURATION STRUCTURE
  //
  //  printerConfig shape (mirrors MongoDB SettingsSchema.printerConfig):
  //  {
  //    billPrinter:         string,  // OS printer name assigned to bill role
  //    billWidthProfile:    string,  // WidthProfiles id for bill printer (Phase 15)
  //    kotPrinter:          string,  // OS printer name assigned to KOT role
  //    kotWidthProfile:     string,  // WidthProfiles id for KOT printer (Phase 15)
  //    receiptPrinter:      string,  // OS printer name assigned to receipt role
  //    receiptWidthProfile: string,  // WidthProfiles id for receipt printer (Phase 15)
  //    counterPrinter:      string,  // OS printer name assigned to counter role
  //    counterWidthProfile: string,  // WidthProfiles id for counter printer (Phase 15)
  //    routingRules:        []       // Reserved for future conditional routing
  //  }
  //
  //  Empty string '' means "unassigned" — not an error.
  //  Empty width profile '' means "use WidthProfiles.getDefault()" — not an error.
  // ══════════════════════════════════════════════════════════════════════════

  // ── Width profile default helper ─────────────────────────────────────────
  // Returns the id of the default width profile ('w80') without crashing if
  // WidthProfiles is not yet loaded. Used only in _defaults initialisation.
  function _defaultWidthId() {
    try {
      if (global.WidthProfiles && typeof global.WidthProfiles.getDefault === 'function') {
        var def = global.WidthProfiles.getDefault();
        return (def && def.id) ? def.id : 'w80';
      }
    } catch (e) { /* non-fatal */ }
    return 'w80';
  }

  var _defaults = {
    billPrinter:         '',
    billWidthProfile:    '',  // '' → resolved to WidthProfiles.getDefault() at runtime
    kotPrinter:          '',
    kotWidthProfile:     '',
    receiptPrinter:      '',
    receiptWidthProfile: '',
    counterPrinter:      '',
    counterWidthProfile: '',
    routingRules:        [],
  };

  // In-memory cache — populated by loadFromAPI()
  var _config  = JSON.parse(JSON.stringify(_defaults));
  var _loaded  = false;   // true after first successful API load
  var _loading = false;   // guard against concurrent loads

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _origin() {
    return (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    ) ? 'http://localhost:3000' : window.location.origin;
  }

  function _token() {
    try { return localStorage.getItem('tf_token') || ''; } catch(e) { return ''; }
  }

  function _merge(remote) {
    return {
      billPrinter:         typeof remote.billPrinter         === 'string' ? remote.billPrinter         : '',
      billWidthProfile:    typeof remote.billWidthProfile    === 'string' ? remote.billWidthProfile    : '',
      kotPrinter:          typeof remote.kotPrinter          === 'string' ? remote.kotPrinter          : '',
      kotWidthProfile:     typeof remote.kotWidthProfile     === 'string' ? remote.kotWidthProfile     : '',
      receiptPrinter:      typeof remote.receiptPrinter      === 'string' ? remote.receiptPrinter      : '',
      receiptWidthProfile: typeof remote.receiptWidthProfile === 'string' ? remote.receiptWidthProfile : '',
      counterPrinter:      typeof remote.counterPrinter      === 'string' ? remote.counterPrinter      : '',
      counterWidthProfile: typeof remote.counterWidthProfile === 'string' ? remote.counterWidthProfile : '',
      routingRules:        Array.isArray(remote.routingRules) ? remote.routingRules : [],
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  LOAD FROM API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * loadFromAPI()
   *
   * Fetches printerConfig from MongoDB via GET /api/settings.
   * Updates the in-memory cache on success.
   * Silently falls back to existing cache on failure — never crashes.
   *
   * Phase 7+: PrintService will call this on startup before dispatching jobs.
   *
   * @returns {Promise<object>}  — resolved with the loaded config
   */
  function loadFromAPI() {
    if (_loading) {
      console.log('[PrinterConfig] loadFromAPI() — already in progress, skipping.');
      return Promise.resolve(getAll());
    }

    const token = _token();
    if (!token) {
      console.warn('[PrinterConfig] loadFromAPI() — no auth token. Using in-memory cache.');
      return Promise.resolve(getAll());
    }

    _loading = true;

    return fetch(_origin() + '/api/settings', {
      headers: { 'Authorization': 'Bearer ' + token },
    })
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(data) {
      if (data && data.printerConfig) {
        _config = _merge(data.printerConfig);
        _loaded = true;
        console.log('[PrinterConfig] ✅ loadFromAPI() — config loaded from MongoDB:',
          'bill:', _config.billPrinter    || '(none)', '/', _config.billWidthProfile    || 'default',
          'kot:',  _config.kotPrinter     || '(none)', '/', _config.kotWidthProfile     || 'default',
          'rcpt:', _config.receiptPrinter || '(none)', '/', _config.receiptWidthProfile || 'default',
          'ctr:',  _config.counterPrinter || '(none)', '/', _config.counterWidthProfile || 'default');

        // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────
        // Sync MongoDB values back into the window-level globals that
        // print-helpers.js, counter.js, and PrintService all read.
        // This closes the race condition where PrinterConfig loads AFTER
        // loadSettings() has already run — the globals would otherwise
        // keep stale empty-string values.
        if (_config.billPrinter)    { window.BILL_PRINTER    = _config.billPrinter;    }
        if (_config.kotPrinter)     { window.KITCHEN_PRINTER = _config.kotPrinter;     }
        console.log('[THERMAL PRINTER FIX] PrinterConfig hydrated globals:',
          'BILL_PRINTER =', JSON.stringify(window.BILL_PRINTER || ''),
          '| KITCHEN_PRINTER =', JSON.stringify(window.KITCHEN_PRINTER || ''));
        // ── END THERMAL PRINTER FIX ─────────────────────────────────────────
      } else {
        console.log('[PrinterConfig] loadFromAPI() — no printerConfig in response; using defaults.');
      }
      return getAll();
    })
    .catch(function(err) {
      console.warn('[PrinterConfig] loadFromAPI() error (non-fatal):', err && err.message);
      return getAll();
    })
    .finally(function() {
      _loading = false;
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SAVE TO API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * saveToAPI(updates)
   *
   * Persists a printerConfig update to MongoDB via POST /api/settings.
   * Merges updates into the in-memory cache optimistically before the call.
   * Rolls back on API failure.
   *
   * @param {object} updates  — partial printerConfig fields to update
   * @returns {Promise<{ success: boolean, message: string }>}
   */
  function saveToAPI(updates) {
    if (!updates || typeof updates !== 'object') {
      return Promise.resolve({ success: false, message: 'No updates provided.' });
    }

    const token = _token();
    if (!token) {
      return Promise.resolve({ success: false, message: 'Not authenticated. Cannot save.' });
    }

    // Validate: each field must be a string (empty is fine)
    var validation = _validate(updates);
    if (!validation.valid) {
      return Promise.resolve({ success: false, message: validation.message });
    }

    // Optimistic update
    var rollback = JSON.parse(JSON.stringify(_config));
    _config = _merge(Object.assign({}, _config, updates));

    var payload = { printerConfig: getAll() };

    return fetch(_origin() + '/api/settings', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify(payload),
    })
    .then(function(r) {
      if (!r.ok) return r.json().then(function(d) { throw new Error(d.message || 'HTTP ' + r.status); });
      return r.json();
    })
    .then(function(data) {
      console.log('[PrinterConfig] ✅ saveToAPI() — printer config saved to MongoDB.');
      return { success: true, message: data.message || 'Printer config saved.' };
    })
    .catch(function(err) {
      // Roll back optimistic update
      _config = rollback;
      var msg = (err && err.message) || 'Failed to save printer config.';
      console.error('[PrinterConfig] saveToAPI() error:', msg);
      return { success: false, message: msg };
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _validate(updates)
   *
   * Validates a printerConfig update object.
   * Rules:
   *  - Each known field must be a string if present (empty string is valid)
   *  - routingRules must be an array if present
   *  - Unknown fields are ignored (not an error)
   *  - No printer existence check here — PrinterDiscovery handles that
   *
   * @param {object} updates
   * @returns {{ valid: boolean, message: string }}
   */
  function _validate(updates) {
    var stringFields = [
      'billPrinter',    'billWidthProfile',
      'kotPrinter',     'kotWidthProfile',
      'receiptPrinter', 'receiptWidthProfile',
      'counterPrinter', 'counterWidthProfile',
    ];
    for (var i = 0; i < stringFields.length; i++) {
      var k = stringFields[i];
      if (updates[k] !== undefined && typeof updates[k] !== 'string') {
        return { valid: false, message: k + ' must be a string.' };
      }
    }
    if (updates.routingRules !== undefined && !Array.isArray(updates.routingRules)) {
      return { valid: false, message: 'routingRules must be an array.' };
    }
    return { valid: true, message: '' };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ROLE RESOLUTION  (Phase 7 readiness)
  //  These methods are the primary API for PrintService in Phase 7+.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getBillPrinter()
   * Returns the OS printer name assigned to the bill role.
   * Returns '' if unassigned.
   * Phase 7+: PrintService.printBill() calls this to resolve the target printer.
   * @returns {string}
   */
  function getBillPrinter()    { return _config.billPrinter    || ''; }

  /**
   * getKOTPrinter()
   * Returns the OS printer name assigned to the KOT role.
   * Returns '' if unassigned.
   * Phase 7+: PrintService.printKOT() calls this to resolve the target printer.
   * @returns {string}
   */
  function getKOTPrinter()     { return _config.kotPrinter     || ''; }

  /**
   * getReceiptPrinter()
   * @returns {string}
   */
  function getReceiptPrinter() { return _config.receiptPrinter || ''; }

  /**
   * getCounterPrinter()
   * @returns {string}
   */
  function getCounterPrinter() { return _config.counterPrinter || ''; }

  // ── Phase 15: Width profile resolution ────────────────────────────────────
  // Each getter returns the configured width profile id for the role.
  // If empty (not configured), falls back to WidthProfiles.getDefault().id.
  // If WidthProfiles is not loaded, falls back to the hardcoded literal 'w80'.

  function _resolveWidth(storedId) {
    if (storedId) return storedId;
    try {
      if (global.WidthProfiles && typeof global.WidthProfiles.getDefault === 'function') {
        var def = global.WidthProfiles.getDefault();
        return (def && def.id) ? def.id : 'w80';
      }
    } catch (e) { /* non-fatal */ }
    return 'w80';
  }

  /**
   * getBillWidthProfile()
   * Returns the resolved width profile id for the bill printer.
   * Falls back to WidthProfiles.getDefault() if not configured.
   * @returns {string}
   */
  function getBillWidthProfile()    { return _resolveWidth(_config.billWidthProfile);    }

  /**
   * getKOTWidthProfile()
   * Returns the resolved width profile id for the KOT printer.
   * @returns {string}
   */
  function getKOTWidthProfile()     { return _resolveWidth(_config.kotWidthProfile);     }

  /**
   * getReceiptWidthProfile()
   * Returns the resolved width profile id for the receipt printer.
   * @returns {string}
   */
  function getReceiptWidthProfile() { return _resolveWidth(_config.receiptWidthProfile); }

  /**
   * getCounterWidthProfile()
   * Returns the resolved width profile id for the counter printer.
   * @returns {string}
   */
  function getCounterWidthProfile() { return _resolveWidth(_config.counterWidthProfile); }

  /**
   * getPrinterForRole(role)
   * Generic role resolver. Returns '' for unknown roles.
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @returns {string}
   */
  function getPrinterForRole(role) {
    switch (role) {
      case 'bill':    return getBillPrinter();
      case 'kot':     return getKOTPrinter();
      case 'receipt': return getReceiptPrinter();
      case 'counter': return getCounterPrinter();
      default:
        console.warn('[PrinterConfig] getPrinterForRole() — unknown role:', role);
        return '';
    }
  }

  /**
   * getWidthProfileForRole(role)
   * Returns the resolved width profile id for the given role.
   * Falls back to WidthProfiles.getDefault() if not configured.
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @returns {string}
   */
  function getWidthProfileForRole(role) {
    switch (role) {
      case 'bill':    return getBillWidthProfile();
      case 'kot':     return getKOTWidthProfile();
      case 'receipt': return getReceiptWidthProfile();
      case 'counter': return getCounterWidthProfile();
      default:
        console.warn('[PrinterConfig] getWidthProfileForRole() — unknown role:', role);
        return _resolveWidth('');
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIG ACCESS
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * getAll()
   * Returns a deep copy of the current in-memory config.
   * @returns {object}
   */
  function getAll() {
    return JSON.parse(JSON.stringify(_config));
  }

  /**
   * isLoaded()
   * Returns true if the config has been successfully loaded from MongoDB at least once.
   * @returns {boolean}
   */
  function isLoaded() {
    return _loaded;
  }

  /**
   * reset()
   * Resets the in-memory config to defaults.
   * Does NOT persist to MongoDB — call saveToAPI(_defaults) explicitly if needed.
   */
  function reset() {
    _config = JSON.parse(JSON.stringify(_defaults));
    _loaded = false;
    console.log('[PrinterConfig] reset() — in-memory config reset to defaults.');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    return {
      phase:   '15',
      module:  'printer-config',
      loaded:  _loaded,
      loading: _loading,
      config:  getAll(),
      assigned: {
        bill:    !!_config.billPrinter,
        kot:     !!_config.kotPrinter,
        receipt: !!_config.receiptPrinter,
        counter: !!_config.counterPrinter,
      },
      widthProfiles: {
        bill:    getBillWidthProfile(),
        kot:     getKOTWidthProfile(),
        receipt: getReceiptWidthProfile(),
        counter: getCounterWidthProfile(),
      },
      note: _loaded
        ? 'Config loaded from MongoDB.'
        : 'Config not yet loaded from MongoDB — using defaults.',
    };
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.PrinterConfig = {
    _phase:   '15',
    _module:  'printer-config',

    // Authority: load / save
    loadFromAPI:  loadFromAPI,
    saveToAPI:    saveToAPI,

    // Role resolution (Phase 7 readiness)
    getBillPrinter:    getBillPrinter,
    getKOTPrinter:     getKOTPrinter,
    getReceiptPrinter: getReceiptPrinter,
    getCounterPrinter: getCounterPrinter,
    getPrinterForRole: getPrinterForRole,

    // Width profile resolution (Phase 15)
    getBillWidthProfile:    getBillWidthProfile,
    getKOTWidthProfile:     getKOTWidthProfile,
    getReceiptWidthProfile: getReceiptWidthProfile,
    getCounterWidthProfile: getCounterWidthProfile,
    getWidthProfileForRole: getWidthProfileForRole,

    // Config access
    getAll:   getAll,
    isLoaded: isLoaded,
    reset:    reset,

    // Diagnostics
    status: status,
  };

  console.log('[PrinterConfig] ✅ Phase 15 loaded — Width Profile integration active. Call loadFromAPI() to hydrate from MongoDB.');

}(window));

/* ── print-service.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/print-service.js
//  TableFlow Native POS Printing — Phase 11
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Single-authority coordinator for ALL print requests.
//  window.printerAPI (Electron IPC) is the sole printing path.
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//    printBill()    → _wrapAsHtml() → window.printerAPI.printBill()    → IPC
//    printKOT()     → _wrapAsHtml() → window.printerAPI.printKOT()     → IPC
//    reprintBill()  → _wrapAsHtml() → window.printerAPI.reprintBill()  → IPC
//    testPrint()    →                 window.printerAPI.testPrint()     → IPC
//
//  PAYLOAD CONTRACT  (Phase 11 root-cause fix)
//  ─────────────────────────────────────────────────────────────────────────
//  PrinterEngine.execute() requires:
//    job.content.html  — a complete HTML string (DOCTYPE … </html>)
//
//  print-helpers.js passes:
//    ctx.content  — a plain-text string (monospace receipt lines)
//
//  This file is the only place that knows both sides.
//  _wrapAsHtml(plainText) converts plain text → HTML before every IPC call.
//  No other file is modified.
//
//  HTML WRAPPER SPEC
//  ─────────────────────────────────────────────────────────────────────────
//  • DOCTYPE HTML5
//  • @page margin: 0 — no browser-added margins
//  • body font-family: 'Courier New', Courier, monospace
//  • font-size: 12px — matches 58mm / 80mm thermal paper density
//  • white-space: pre — preserves all spacing and newlines exactly
//  • line-height: 1.2
//  • No colour, no images — content is plain-text receipt lines
//
//  KOT FLOW
//  ─────────────────────────────────────────────────────────────────────────
//    Counter
//    ↓ printKOT() [print-helpers.js]
//    ↓ PrintService.printKOT()      ← this file
//    ↓ _resolveKOTPrinter()
//    ↓ _wrapAsHtml(plainText)
//    ↓ window.printerAPI.printKOT({ content: { html: '...' }, ... })
//    ↓ Electron IPC → PrintQueue → PrinterEngine → Printer
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//    1. print-constants.js
//    2. printer-config.js
//    3. print-service.js  ← this file
//    4. print-helpers.js
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.PrintService && global.PrintService._phase === '18') {
    console.log('[PrintService] Already loaded (Phase 11) — skipping re-init.');
    return;
  }

  // ── Internal logging ──────────────────────────────────────────────────────
  function _log(msg, data) {
    if (data !== undefined) console.log('[PrintService] ' + msg, data);
    else                    console.log('[PrintService] ' + msg);
  }

  function _err(msg, data) {
    if (data !== undefined) console.error('[PrintService] ' + msg, data);
    else                    console.error('[PrintService] ' + msg);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BRIDGE GUARD
  //  window.printerAPI is the only printing path. Checked at load time and
  //  again inside every public method before any IPC call is attempted.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * isNativeBridgeAvailable()
   * Returns true if window.printerAPI is present with all required methods.
   * @returns {boolean}
   */
  function isNativeBridgeAvailable() {
    try {
      return !!(
        global.printerAPI &&
        typeof global.printerAPI.getPrinters    === 'function' &&
        typeof global.printerAPI.printBill      === 'function' &&
        typeof global.printerAPI.printKOT       === 'function' &&
        typeof global.printerAPI.reprintBill    === 'function' &&
        typeof global.printerAPI.testPrint      === 'function' &&
        typeof global.printerAPI.getQueueStatus === 'function'
      );
    } catch (e) {
      return false;
    }
  }

  if (!isNativeBridgeAvailable()) {
    console.error(
      '[PrintService] ⚠️  window.printerAPI not available at load time. ' +
      'All print calls will fail until the Electron bridge is present.'
    );
  } else {
    _log('Phase 11 — window.printerAPI ✅ AVAILABLE. Native Electron transport active.');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HTML WRAPPER  (Phase 11 root-cause fix)
  //
  //  PrinterEngine.execute() requires:
  //    job.content.html  — a complete, renderable HTML document string
  //
  //  print-helpers.js produces:
  //    plain-text strings — monospace receipt lines joined with '\n'
  //
  //  _wrapAsHtml() is the single, permanent conversion point.
  //  It is called by printBill(), printKOT(), and reprintBill() before
  //  every IPC dispatch. The wrapper is intentionally minimal:
  //    • @page margin: 0      — suppresses browser print margins
  //    • white-space: pre     — preserves all spacing / alignment exactly
  //    • Courier New 12px     — matches thermal paper character width
  //    • No colour or images  — receipt content only
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _wrapAsHtml(plainText, widthProfileId)
   *
   * Converts a plain-text receipt string into a complete HTML document
   * suitable for loading into Electron's hidden print window.
   *
   * Phase 18.2: Uses WidthProfiles registry values for font-size, margin,
   * and line-height instead of hardcoded constants. Falls back to safe
   * hardcoded values if WidthProfiles is unavailable.
   *
   * @param  {string} plainText       — monospace receipt lines
   * @param  {string} [widthProfileId] — WidthProfiles id used to resolve CSS values
   * @returns {string}                — complete HTML document string
   */
  function _wrapAsHtml(plainText, widthProfileId) {
    // ── Phase 18.2: Resolve styling from WidthProfiles registry ──────────────
    // Safe defaults match former hardcoded values — zero regression if registry absent.
    var fontSizePx   = 12;
    var bodyMarginPx = 4;
    var lineHeightEm = 1.2;
    var fontFamily   = '"Courier New", Courier, monospace';

    try {
      if (typeof global.WidthProfiles !== 'undefined' &&
          typeof global.WidthProfiles.getById === 'function') {
        var profileId = (widthProfileId && typeof widthProfileId === 'string' && widthProfileId.trim())
          ? widthProfileId.trim()
          : null;
        var profile = profileId
          ? (global.WidthProfiles.getById(profileId) || global.WidthProfiles.getDefault())
          : global.WidthProfiles.getDefault();
        if (profile) {
          if (typeof profile.fontSizePx   === 'number') fontSizePx   = profile.fontSizePx;
          if (typeof profile.bodyMarginPx === 'number') bodyMarginPx = profile.bodyMarginPx;
          if (typeof profile.lineHeightEm === 'number') lineHeightEm = profile.lineHeightEm;
          if (typeof profile.fontFamily   === 'string' && profile.fontFamily) fontFamily = profile.fontFamily;
          _log('_wrapAsHtml() — profile: ' + profile.id +
            ' | fontSizePx: ' + fontSizePx +
            ' | bodyMarginPx: ' + bodyMarginPx +
            ' | lineHeightEm: ' + lineHeightEm);
        }
      }
    } catch (e) {
      _err('_wrapAsHtml() — WidthProfiles lookup threw (non-fatal, using defaults):', e);
    }
    // ── End Phase 18.2 profile styling ────────────────────────────────────────

    // Escape HTML entities so receipt characters render literally.
    var escaped = String(plainText || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // ── Phase 18.3: Smart HTML Receipt Renderer ──────────────────────────────
    // Converts plain-text receipt lines into a proper HTML receipt
    // with centered headers, separator lines, and right-aligned amounts.
    // This produces a clean receipt matching professional POS output.

    var lines = String(plainText || '').split('\n');
    var htmlLines = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];

      // Separator lines (=== or ---)
      if (/^[=\-]{4,}$/.test(line.trim())) {
        var sepChar = line.trim()[0] === '=' ? '2px solid #000' : '1px dashed #000';
        htmlLines.push('<hr style="border:0;border-top:' + sepChar + ';margin:2px 0;">');
        continue;
      }

      // Empty line
      if (line.trim() === '') {
        htmlLines.push('<div style="height:4px"></div>');
        continue;
      }

      // Header lines — centered (restaurant name, address, etc.)
      // Heuristic: short lines at top, or lines with no Rs./amount pattern
      var isAmountLine = /Rs\./.test(line) || /TOTAL/i.test(line) || /Subtotal/i.test(line) ||
                         /GST/i.test(line) || /CGST/i.test(line) || /SGST/i.test(line) ||
                         /Round/i.test(line) || /Pay/i.test(line);

      // Lines with left content AND right amount (two-column)
      var twoColMatch = line.match(/^(.+?)\s{2,}(Rs\.\S+)\s*$/);
      if (twoColMatch) {
        htmlLines.push(
          '<div style="display:flex;justify-content:space-between;margin:1px 0;">' +
          '<span>' + twoColMatch[1].trim() + '</span>' +
          '<span>' + twoColMatch[2].trim() + '</span>' +
          '</div>'
        );
        continue;
      }

      // Invoice/Date/Time/Table/Order lines — left aligned
      var isMetaLine = /^(Invoice|Date|Time|Table|Order|Print|Pay|Custome|Customer)/.test(line.trim());
      if (isMetaLine) {
        htmlLines.push('<div style="text-align:left;margin:1px 0;">' + line.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
        continue;
      }

      // GRAND TOTAL / TOTAL lines — bold, larger
      if (/GRAND TOTAL|GRAND/i.test(line) && /Rs\./.test(line)) {
        var gtMatch = line.match(/^(.+?)\s{2,}(Rs\.\S+)\s*$/);
        if (gtMatch) {
          htmlLines.push(
            '<div style="display:flex;justify-content:space-between;font-size:' + (fontSizePx + 2) + 'px;font-weight:900;margin:2px 0;">' +
            '<span>' + gtMatch[1].trim() + '</span>' +
            '<span>' + gtMatch[2].trim() + '</span>' +
            '</div>'
          );
          continue;
        }
      }

      // Center aligned lines (short, no special pattern — headers, footer)
      var trimmed = line.trim();
      var isCenterLine = trimmed.length > 0 && trimmed.length <= 32 && !isAmountLine;
      if (isCenterLine) {
        htmlLines.push('<div style="text-align:center;margin:1px 0;">' + trimmed.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
        continue;
      }

      // Default: left aligned
      htmlLines.push('<div style="text-align:left;margin:1px 0;">' + line.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</div>');
    }

    var htmlBody = htmlLines.join('\n');

    return (
      '<!DOCTYPE html>' +
      '<html>' +
      '<head>' +
      '<meta charset="UTF-8">' +
      '<style>' +
        '@page { margin: 0; size: ' + (widthProfileId === 'w80' ? '80mm' : '58mm') + ' auto; }' +
        'body {' +
          'font-family: \'Courier New\', Courier, monospace;' +
          'font-size: ' + fontSizePx + 'px;' +
          'font-weight: bold;' +
          'color: #000;' +
          '-webkit-print-color-adjust: exact;' +
          'print-color-adjust: exact;' +
          'line-height: ' + lineHeightEm + ';' +
          'margin: ' + bodyMarginPx + 'px;' +
          'padding: 0;' +
          'width: 100%;' +
        '}' +
        'hr { margin: 2px 0; }' +
        'div { word-break: break-word; }' +
      '</style>' +
      '</head>' +
      '<body>' + htmlBody + '</body>' +
      '</html>'
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  STRUCTURED RESPONSE HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _ok(jobId, extra) {
    return Object.assign({ success: true, jobId: jobId || null }, extra || {});
  }

  function _fail(reason, extra) {
    return Object.assign({ success: false, jobId: null, error: reason || 'Unknown error' }, extra || {});
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AUDIT EVENT HELPERS
  //  Emits on window.eventBus so PrintSequenceManager / ActivityLogger /
  //  InvoiceLifecycleManager receive the same events as before.
  // ══════════════════════════════════════════════════════════════════════════

  function _emitEvent(name, payload) {
    if (typeof global.eventBus !== 'undefined') {
      try { global.eventBus.emit(name, payload); } catch (_) {}
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KOT PRINTER RESOLUTION
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.printerName              — caller-specified override
  //    2. PrinterConfig.getKOTPrinter() — role-assigned KOT printer
  //    3. ''                            — OS default (Electron decides)
  // ══════════════════════════════════════════════════════════════════════════

  function _resolveKOTPrinter(ctx) {
    if (ctx && ctx.printerName && typeof ctx.printerName === 'string' && ctx.printerName.trim()) {
      _log('_resolveKOTPrinter() — caller override: ' + ctx.printerName);
      return ctx.printerName.trim();
    }
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getKOTPrinter === 'function') {
      var assigned = global.PrinterConfig.getKOTPrinter();
      if (assigned && assigned.trim()) {
        _log('_resolveKOTPrinter() — PrinterConfig: ' + assigned);
        return assigned.trim();
      }
    }
    // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────────
    // window.KITCHEN_PRINTER fallback — mirrors the bill printer fix above.
    if (typeof global.KITCHEN_PRINTER === 'string' && global.KITCHEN_PRINTER.trim()) {
      _log('_resolveKOTPrinter() — window.KITCHEN_PRINTER fallback: ' + global.KITCHEN_PRINTER.trim());
      return global.KITCHEN_PRINTER.trim();
    }
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
    _log('_resolveKOTPrinter() — no assignment, using OS default.');
    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BILL PRINTER RESOLUTION  (Phase 26A.1)
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.printerName              — caller-specified override
  //    2. PrinterConfig.getBillPrinter() — role-assigned bill printer
  //    3. ''                            — OS default (Electron decides)
  // ══════════════════════════════════════════════════════════════════════════

  function _resolveBillPrinter(ctx) {
    // Priority 1: caller-specified override
    if (ctx && ctx.printerName && typeof ctx.printerName === 'string' && ctx.printerName.trim()) {
      _log('[BILL PRINTER] Configured: (caller override) | Resolved: ' + ctx.printerName.trim());
      return ctx.printerName.trim();
    }

    // Priority 2: PrinterConfig in-memory cache (MongoDB authority)
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getBillPrinter === 'function') {
      var assigned = global.PrinterConfig.getBillPrinter();
      _log('[BILL PRINTER] Configured: ' + (assigned || '(none)'));
      if (assigned && assigned.trim()) {
        _log('[BILL PRINTER] Resolved: ' + assigned.trim());
        return assigned.trim();
      }
    }

    // ── THERMAL PRINTER FIX (Phase 26A.3) ──────────────────────────────────
    // Priority 3: window.BILL_PRINTER — set by counter.js loadSettings()
    //   from /api/settings. This is the correct thermal printer name saved in
    //   the settings page. Without this fallback, if PrinterConfig.loadFromAPI()
    //   has not yet resolved (race condition on page load), we silently fall
    //   through to OS default — which is the PDF printer on the developer machine.
    if (typeof global.BILL_PRINTER === 'string' && global.BILL_PRINTER.trim()) {
      _log('[BILL PRINTER] Configured: (window.BILL_PRINTER fallback) | Resolved: ' + global.BILL_PRINTER.trim());
      return global.BILL_PRINTER.trim();
    }
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────

    _log('[BILL PRINTER] Configured: (none) | Resolved: (OS default)');
    return '';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  WIDTH PROFILE RESOLUTION  (Phase 18)
  //
  //  Resolves the WidthProfiles id for a given print role so PrinterEngine
  //  can set the correct Electron page size.
  //
  //  Resolution chain (highest → lowest priority):
  //    1. ctx.widthProfileId       — explicit caller override
  //    2. PrinterConfig.getWidthProfileForRole(role)  — configured assignment
  //    3. 'w80'                    — hardcoded safe default
  //
  //  Never throws.  Returns a non-empty string always.
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * _resolveWidthProfileId(role, ctx)
   *
   * @param {string} role  — 'bill' | 'kot' | 'receipt' | 'counter'
   * @param {object} ctx   — call context (may contain .widthProfileId override)
   * @returns {string}     — a WidthProfiles id ('w57'|'w58'|'w76'|'w80'|'w112'|'a4'|custom)
   */
  function _resolveWidthProfileId(role, ctx) {
    // 1. Caller override
    if (ctx && ctx.widthProfileId && typeof ctx.widthProfileId === 'string' && ctx.widthProfileId.trim()) {
      _log('_resolveWidthProfileId(' + role + ') — caller override: ' + ctx.widthProfileId);
      return ctx.widthProfileId.trim();
    }

    // 2. PrinterConfig role assignment
    try {
      if (typeof global.PrinterConfig !== 'undefined' &&
          typeof global.PrinterConfig.getWidthProfileForRole === 'function') {
        var assigned = global.PrinterConfig.getWidthProfileForRole(role);
        if (assigned && assigned.trim()) {
          _log('_resolveWidthProfileId(' + role + ') — PrinterConfig: ' + assigned);
          return assigned.trim();
        }
      }
    } catch (e) {
      _err('_resolveWidthProfileId() — PrinterConfig lookup threw:', e);
    }

    // 3. Hardcoded safe default
    _log('_resolveWidthProfileId(' + role + ') — using hardcoded default w80.');
    return 'w80';
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  KOT PAYLOAD VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  function _validateKOTPayload(ctx) {
    if (!ctx || typeof ctx !== 'object') {
      return { valid: false, reason: 'KOT context is missing or invalid' };
    }
    var content = ctx.content;
    if (typeof content !== 'string') {
      return { valid: false, reason: 'KOT content must be a string (got ' + typeof content + ')' };
    }
    if (!content || content.trim() === '') {
      return { valid: false, reason: 'KOT content is empty — no items to print' };
    }
    return { valid: true, reason: null };
  }

  // ── Session diagnostics ───────────────────────────────────────────────────
  var _stats = {
    billRequests:    0,
    kotRequests:     0,
    reprintRequests: 0,
    testRequests:    0,
    kotErrors:       0,
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * printBill(ctx)
   *
   * Receives plain-text bill content from print-helpers.js, wraps it as HTML,
   * and dispatches via window.printerAPI.printBill() over Electron IPC.
   *
   * ctx shape (from print-helpers.js printBill()):
   * {
   *   content:     string,   — plain-text receipt lines ('\n'-joined)
   *   printerName: string,   — OS printer name (optional)
   *   logoUrl:     string,   — optional (not rendered in Phase 11 plain-text wrap)
   *   orderId:     string,
   *   invoiceNumber: string,
   *   table:       string,
   * }
   *
   * Payload sent to IPC (ctx.content replaced with content object):
   * {
   *   ...ctx,
   *   content: { html: string }   — complete HTML document
   * }
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function printBill(ctx) {
    _stats.billRequests++;
    _log('printBill()', {
      orderId:       ctx && ctx.orderId,
      invoiceNumber: ctx && ctx.invoiceNumber,
      table:         ctx && ctx.table,
    });

    // ── [PHASE 26A.2 TRACE — STAGE 2] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 2 | print-service.js | printBill() | Incoming ctx.printerName:', (ctx && ctx.printerName !== undefined) ? JSON.stringify(ctx.printerName) : '(not present on ctx)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    if (!isNativeBridgeAvailable()) {
      _err('printBill() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    var plainText = ctx && ctx.content ? ctx.content : '';
    if (!plainText || plainText.trim() === '') {
      _err('printBill() — content is empty.');
      return Promise.resolve(_fail('Bill content is empty'));
    }

    // ── Phase 26A.1: Resolve bill printer (mirrors _resolveKOTPrinter) ────
    var resolvedBillPrinter = _resolveBillPrinter(ctx);

    // ── [PHASE 26A.2 TRACE — STAGE 3] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 3 | print-service.js | _resolveBillPrinter() | Resolved Printer:', resolvedBillPrinter ? JSON.stringify(resolvedBillPrinter) : '(empty string — will use OS default)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var billProfileId = _resolveWidthProfileId('bill', ctx);
    var htmlContent = _wrapAsHtml(plainText, billProfileId);

    // Build IPC payload: replace flat content string with content.html object
    // logoUrl is passed through so printer-engine can embed it as ESC/POS bitmap
    var ipcCtx = Object.assign({}, ctx, {
      printerName:      resolvedBillPrinter || undefined,
      content:          { html: htmlContent, widthProfileId: billProfileId, plainText: plainText },
      logoUrl:          (ctx && ctx.logoUrl) ? ctx.logoUrl : undefined,
      printerWidthDots: (billProfileId === 'w80') ? 576 : 384,
    });

    _log('[BILL PRINTER] IPC printerName: ' + (resolvedBillPrinter || '(OS default)'));
    _log('printBill() — plain text wrapped as HTML (' + htmlContent.length + ' chars). Dispatching IPC.');

    // Audit: print:started
    _emitEvent('print:started', {
      contentLength: plainText.length,
      hasLogo:       !!(ctx && ctx.logoUrl && ctx.logoUrl.length > 0),
      ts:            Date.now(),
    });

    return Promise.resolve(global.printerAPI.printBill(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _log('[BILL PRINTER] Electron deviceName: ' + (resolvedBillPrinter || '(OS default)'));
          _emitEvent('print:completed', {
            printerName: resolvedBillPrinter || 'default',
            ts:          Date.now(),
          });
          _log('printBill() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        var result = _fail((res && res.error) || 'Native printBill failed');
        _emitEvent('print:failed', { error: result.error, ts: Date.now() });
        _err('printBill() — failed: ' + result.error);
        return result;
      })
      .catch(function(err) {
        var result = _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
        _emitEvent('print:failed', { error: result.error, ts: Date.now() });
        _err('printBill() — IPC error:', err);
        return result;
      });
  }

  /**
   * printKOT(ctx)
   *
   * Receives plain-text KOT content from print-helpers.js, wraps it as HTML,
   * and dispatches via window.printerAPI.printKOT() over Electron IPC.
   *
   * ctx shape (from print-helpers.js printKOT()):
   * {
   *   content:     string,   — plain-text KOT lines from generateKOTText()
   *   orderId:     string,
   *   table:       string,
   *   printerName: string,   — optional override
   *   printerRole: string,   — optional: 'kot' | 'kitchen' | 'bar' | 'counter'
   * }
   *
   * Payload sent to IPC:
   * {
   *   ...enrichedCtx,
   *   content: { html: string }   — complete HTML document
   * }
   *
   * Error types:
   *   INVALID_PAYLOAD     — ctx missing or content empty/non-string
   *   NATIVE_API_UNAVAILABLE — window.printerAPI absent
   *   NATIVE_PRINT_FAILED — printerAPI returned success=false
   *   IPC_ERROR           — Electron IPC layer threw
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null, errorType?: string }>}
   */
  function printKOT(ctx) {
    _stats.kotRequests++;
    _log('printKOT()', {
      orderId: ctx && ctx.orderId,
      table:   ctx && ctx.table,
    });

    // Validate payload
    var validation = _validateKOTPayload(ctx);
    if (!validation.valid) {
      _err('printKOT() — invalid payload: ' + validation.reason);
      _stats.kotErrors++;
      _emitEvent('printer:error', {
        message:   'KOT print failed — ' + validation.reason,
        orderId:   ctx && ctx.orderId,
        errorType: 'INVALID_PAYLOAD',
      });
      return Promise.resolve(_fail(validation.reason, { errorType: 'INVALID_PAYLOAD' }));
    }

    if (!isNativeBridgeAvailable()) {
      _err('printKOT() — window.printerAPI not available.');
      _stats.kotErrors++;
      _emitEvent('printer:error', {
        message:   'KOT print failed — window.printerAPI not available',
        orderId:   ctx && ctx.orderId,
        errorType: 'NATIVE_API_UNAVAILABLE',
      });
      return Promise.resolve(_fail('window.printerAPI not available', { errorType: 'NATIVE_API_UNAVAILABLE' }));
    }

    // Resolve printer
    var resolvedPrinter = _resolveKOTPrinter(ctx);

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var kotProfileId = _resolveWidthProfileId('kot', ctx);
    var kotPlainText = ctx && ctx.content ? ctx.content : '';
    var htmlContent = _wrapAsHtml(kotPlainText, kotProfileId);

    // Build IPC payload: replace flat content string with content.html object
    var ipcCtx = Object.assign({}, ctx, {
      printerName: resolvedPrinter || undefined,
      printerRole: ctx.printerRole || 'kot',
      content:     { html: htmlContent, widthProfileId: kotProfileId, plainText: kotPlainText },
    });

    _log('printKOT() — printer: ' + (resolvedPrinter || '(OS default)') +
      ' | HTML length: ' + htmlContent.length);

    return Promise.resolve(global.printerAPI.printKOT(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _emitEvent('printer:success', {
            job:     'KOT',
            orderId: ctx && ctx.orderId,
            printer: resolvedPrinter || 'default',
          });
          _log('printKOT() ✅ success — orderId: ' + (ctx && ctx.orderId));
          return _ok(res.data && res.data.jobId);
        }
        var errMsg = (res && res.error) || 'Native printKOT failed';
        _stats.kotErrors++;
        _err('printKOT() — failed: ' + errMsg);
        _emitEvent('printer:error', {
          message:   'KOT print failed — ' + errMsg,
          orderId:   ctx && ctx.orderId,
          errorType: 'NATIVE_PRINT_FAILED',
        });
        return _fail(errMsg, { errorType: 'NATIVE_PRINT_FAILED' });
      })
      .catch(function(err) {
        var msg = err && err.message ? err.message : String(err);
        _stats.kotErrors++;
        _err('printKOT() — IPC error:', msg);
        _emitEvent('printer:error', {
          message:   'KOT print failed — IPC error: ' + msg,
          orderId:   ctx && ctx.orderId,
          errorType: 'IPC_ERROR',
        });
        return _fail('IPC error: ' + msg, { errorType: 'IPC_ERROR' });
      });
  }

  /**
   * reprintBill(ctx)
   *
   * Receives plain-text bill content, wraps as HTML, dispatches via
   * window.printerAPI.reprintBill() over Electron IPC.
   * CRITICAL: Never affects revenue, analytics, or order lifecycle state.
   * The isReprint flag is enforced on the Electron side (PrinterEngine).
   *
   * ctx shape: same as printBill() plus { isReprint: true, reprintNumber: number }
   *
   * @param {object} ctx
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function reprintBill(ctx) {
    _stats.reprintRequests++;
    _log('reprintBill()', {
      invoiceNumber: ctx && ctx.invoiceNumber,
      orderId:       ctx && ctx.orderId,
    });

    if (!isNativeBridgeAvailable()) {
      _err('reprintBill() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    var plainText = ctx && ctx.content ? ctx.content : '';
    if (!plainText || plainText.trim() === '') {
      _err('reprintBill() — content is empty.');
      return Promise.resolve(_fail('Reprint content is empty'));
    }

    // ── Phase 11 fix: wrap plain text → HTML ─────────────────────────────
    var reprintProfileId = _resolveWidthProfileId('bill', ctx);
    var htmlContent = _wrapAsHtml(plainText, reprintProfileId);

    // Enforce isReprint flag; replace flat content string with content.html object
    var ipcCtx = Object.assign({}, ctx, {
      isReprint: true,
      content:   { html: htmlContent, widthProfileId: reprintProfileId, plainText: plainText },
    });

    _log('reprintBill() — HTML length: ' + htmlContent.length + '. Dispatching IPC.');

    return Promise.resolve(global.printerAPI.reprintBill(ipcCtx))
      .then(function(res) {
        if (res && res.success) {
          _emitEvent('print:completed', {
            printerName: (ctx && ctx.printerName) || 'default',
            isReprint:   true,
            ts:          Date.now(),
          });
          _log('reprintBill() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        var result = _fail((res && res.error) || 'Native reprintBill failed');
        _emitEvent('print:failed', { error: result.error, isReprint: true, ts: Date.now() });
        _err('reprintBill() — failed: ' + result.error);
        return result;
      })
      .catch(function(err) {
        var result = _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
        _emitEvent('print:failed', { error: result.error, isReprint: true, ts: Date.now() });
        _err('reprintBill() — IPC error:', err);
        return result;
      });
  }

  /**
   * testPrint(printerName)
   *
   * Sends a test page via window.printerAPI.testPrint().
   * The IPC handler in main.js generates the HTML for test jobs —
   * no wrapping required here.
   *
   * @param {string} [printerName]
   * @returns {Promise<{ success: boolean, jobId: string|null }>}
   */
  function testPrint(printerName) {
    _stats.testRequests++;
    _log('testPrint()', { printerName: printerName || '(OS default)' });

    if (!isNativeBridgeAvailable()) {
      _err('testPrint() — window.printerAPI not available.');
      return Promise.resolve(_fail('window.printerAPI not available'));
    }

    return Promise.resolve(global.printerAPI.testPrint(printerName || null))
      .then(function(res) {
        if (res && res.success) {
          _log('testPrint() ✅ success');
          return _ok(res.data && res.data.jobId);
        }
        return _fail((res && res.error) || 'Native testPrint failed');
      })
      .catch(function(err) {
        _err('testPrint() — IPC error:', err);
        return _fail('IPC error: ' + (err && err.message ? err.message : String(err)));
      });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    var kotPrinter = '';
    if (typeof global.PrinterConfig !== 'undefined' &&
        typeof global.PrinterConfig.getKOTPrinter === 'function') {
      kotPrinter = global.PrinterConfig.getKOTPrinter() || '';
    }
    var bridgeOk = isNativeBridgeAvailable();
    return {
      phase:     '18',
      module:    'print-service',
      stats:     Object.assign({}, _stats),
      transport: 'NATIVE_ELECTRON',
      bridge: {
        available: bridgeOk,
        methods:   bridgeOk
          ? ['getPrinters', 'printBill', 'printKOT', 'reprintBill', 'testPrint', 'getQueueStatus']
          : [],
      },
      billRouting: {
        assignedPrinter:     (typeof global.PrinterConfig !== 'undefined' && typeof global.PrinterConfig.getBillPrinter === 'function'
          ? global.PrinterConfig.getBillPrinter() : '') || '(none — using OS default)',
        printerConfigLoaded: typeof global.PrinterConfig !== 'undefined',
      },
      kotRouting: {
        assignedPrinter:     kotPrinter || '(none — using OS default)',
        printerConfigLoaded: typeof global.PrinterConfig !== 'undefined',
      },
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.PrintService = {
    _phase:  '18',
    _module: 'print-service',

    printBill:   printBill,
    printKOT:    printKOT,
    reprintBill: reprintBill,
    testPrint:   testPrint,

    isNativeBridgeAvailable: isNativeBridgeAvailable,

    status: status,
  };

  _log(
    '✅ Phase 18 loaded — Native Electron transport | plain-text → HTML wrapping | Width Profile page size active' +
    ' | window.printerAPI: ' + (isNativeBridgeAvailable() ? 'AVAILABLE' : '⚠️  NOT AVAILABLE')
  );

  // ── Phase 18.4: Auto-load PrinterConfig from MongoDB on startup ──────────
  // This ensures widthProfileId is resolved correctly from saved settings
  // rather than falling back to the hardcoded 'w80' default every time.
  // Non-blocking: fires and forgets — never delays module initialisation.
  (function _autoLoadPrinterConfig() {
    try {
      if (typeof global.PrinterConfig !== 'undefined' &&
          typeof global.PrinterConfig.loadFromAPI === 'function' &&
          !global.PrinterConfig.isLoaded()) {
        global.PrinterConfig.loadFromAPI()
          .then(function(cfg) {
            _log('Auto-loaded PrinterConfig from MongoDB — bill: ' +
              (cfg.billWidthProfile || 'w80(default)') +
              ' | kot: ' + (cfg.kotWidthProfile || 'w80(default)'));
          })
          .catch(function(err) {
            _err('Auto-load PrinterConfig failed (non-fatal, using defaults):', err && err.message);
          });
      }
    } catch (e) { /* non-fatal — defaults will be used */ }
  }());

}(window));

/* ── template-registry.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/template-registry.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Single Source Of Truth for all receipt templates.
//  Manages registration, lookup, default resolution, and listing.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Register templates (from individual template files)
//  ✅ Lookup by templateId → TemplateRegistry.get(id)
//  ✅ Return the system default → TemplateRegistry.getDefault()
//  ✅ List all registered templates → TemplateRegistry.list()
//  ✅ Fallback to 'classic' when requested id not found
//  ✅ Never crash — all paths have safe fallbacks
//
//  TEMPLATE CONTRACT
//  ─────────────────────────────────────────────────────────────────────────
//  Each registered template object MUST have:
//    id:          string           — unique identifier
//    name:        string           — human label (for Settings UI)
//    description: string           — short explanation
//    render:      function(billData, widthProfile) → string
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//  Load this file BEFORE individual template files:
//    1. template-registry.js   ← this file
//    2. classic-template.js    ← self-registers on load
//    3. compact-template.js    ← self-registers on load
//    4. modern-template.js     ← self-registers on load
//    5. hotel-template.js      ← self-registers on load
//    6. template-renderer.js   ← consumes this registry
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ print-helpers.js / generateThermalBill() — untouched
//  ✘ PrinterEngine / PrintService — untouched
//  ✘ WidthProfiles / PrinterConfig — untouched
//  ✘ BillingConfigManager — untouched
//  ✘ Any localStorage keys
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.TemplateRegistry && global.TemplateRegistry._phase === '19') {
    console.log('[TemplateRegistry] Already loaded (Phase 19) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL STATE
  // ══════════════════════════════════════════════════════════════════════════

  // Map of templateId → template object
  var _registry = {};

  // Default template id — used when no templateId specified or lookup fails
  var DEFAULT_TEMPLATE_ID = 'classic';

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  function _validate(template) {
    if (!template || typeof template !== 'object') {
      return 'Template must be an object.';
    }
    if (!template.id || typeof template.id !== 'string') {
      return 'Template must have a string id.';
    }
    if (!template.name || typeof template.name !== 'string') {
      return 'Template must have a string name.';
    }
    if (!template.description || typeof template.description !== 'string') {
      return 'Template must have a string description.';
    }
    if (typeof template.render !== 'function') {
      return 'Template must have a render(billData, widthProfile) function.';
    }
    return null; // valid
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * register(template)
   *
   * Registers a template in the registry.
   * Called automatically by each template file on load (self-registration).
   * Can also be called manually for custom/3rd-party templates.
   *
   * @param {object} template — must satisfy template contract (see above)
   * @returns {boolean} true if registered successfully, false otherwise
   */
  function register(template) {
    var err = _validate(template);
    if (err) {
      console.error('[TemplateRegistry] register() — invalid template:', err, template);
      return false;
    }

    var isUpdate = !!_registry[template.id];
    _registry[template.id] = template;

    console.log(
      '[TemplateRegistry] ' + (isUpdate ? 'Updated' : 'Registered') + ':',
      template.id, '—', template.name
    );

    return true;
  }

  /**
   * get(templateId)
   *
   * Returns the template object for the given id.
   * Falls back to the 'classic' template if id not found.
   * Falls back to the first registered template if 'classic' not registered.
   * Never returns null (as long as at least one template is registered).
   *
   * @param {string} [templateId]  — template id to look up
   * @returns {object|null}        — template object or null if registry empty
   */
  function get(templateId) {
    // Exact match
    if (templateId && _registry[templateId]) {
      return _registry[templateId];
    }

    // Log a warning if a specific id was requested but not found
    if (templateId && templateId !== DEFAULT_TEMPLATE_ID) {
      console.warn(
        '[TemplateRegistry] get() — template not found:', templateId,
        '— falling back to', DEFAULT_TEMPLATE_ID
      );
    }

    // Fallback: classic
    if (_registry[DEFAULT_TEMPLATE_ID]) {
      return _registry[DEFAULT_TEMPLATE_ID];
    }

    // Last resort: first registered template
    var keys = Object.keys(_registry);
    if (keys.length > 0) {
      console.warn('[TemplateRegistry] get() — classic not registered; using first available:', keys[0]);
      return _registry[keys[0]];
    }

    // Empty registry
    console.error('[TemplateRegistry] get() — registry is empty. No templates loaded.');
    return null;
  }

  /**
   * getDefault()
   *
   * Returns the system default template (classic).
   * Equivalent to get(DEFAULT_TEMPLATE_ID).
   *
   * @returns {object|null}
   */
  function getDefault() {
    return get(DEFAULT_TEMPLATE_ID);
  }

  /**
   * list()
   *
   * Returns metadata for all registered templates.
   * Safe to expose to settings UI — does not include render functions.
   *
   * @returns {Array<{ id, name, description, phase, thermalFriendly }>}
   */
  function list() {
    return Object.keys(_registry).map(function (id) {
      var t = _registry[id];
      return {
        id:              t.id,
        name:            t.name,
        description:     t.description,
        phase:           t.phase           || '19',
        thermalFriendly: t.thermalFriendly !== false,
        supportsLogo:    !!t.supportsLogo,
        minCharWidth:    t.minCharWidth    || 28,
        maxCharWidth:    t.maxCharWidth    || 80,
      };
    });
  }

  /**
   * has(templateId)
   *
   * Returns true if a template with the given id is registered.
   *
   * @param {string} templateId
   * @returns {boolean}
   */
  function has(templateId) {
    return !!(templateId && _registry[templateId]);
  }

  /**
   * unregister(templateId)
   *
   * Removes a template from the registry.
   * Primarily for testing. Cannot unregister 'classic'.
   *
   * @param {string} templateId
   * @returns {boolean} true if removed, false if not found or protected
   */
  function unregister(templateId) {
    if (templateId === DEFAULT_TEMPLATE_ID) {
      console.warn('[TemplateRegistry] unregister() — cannot unregister the default template (classic).');
      return false;
    }
    if (!_registry[templateId]) return false;
    delete _registry[templateId];
    console.log('[TemplateRegistry] Unregistered:', templateId);
    return true;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    return {
      phase:            '19',
      module:           'template-registry',
      registeredCount:  Object.keys(_registry).length,
      defaultTemplate:  DEFAULT_TEMPLATE_ID,
      registeredIds:    Object.keys(_registry),
      templates:        list(),
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.TemplateRegistry = {
    _phase:  '19',
    _module: 'template-registry',

    register,
    get,
    getDefault,
    list,
    has,
    unregister,
    status,
  };

  console.log('[TemplateRegistry] ✅ Phase 19 loaded — registry active, awaiting template registrations.');

}(window));


/* ── classic-template.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/classic-template.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  TEMPLATE: classic
//  ─────────────────────────────────────────────────────────────────────────
//  The Classic Thermal layout.
//  Mirrors the output of generateThermalBill() exactly — zero visual change.
//  This is the REFERENCE template. All other templates diff against this one.
//
//  LAYOUT ANATOMY
//  ─────────────────────────────────────────────────────────────────────────
//  ═══════════════════  ← border (=)
//   RESTAURANT NAME
//   Address
//   Phone
//   GSTIN
//  ═══════════════════
//   ** TAX INVOICE **
//  ───────────────────  ← dashes (-)
//  Invoice:     Date:
//  Time:       Table:
//  ───────────────────
//  ITEM           AMT
//  ...................  ← thin (..)
//  2x Item A    Rs.80
//  ───────────────────
//  Subtotal    Rs.100
//  CGST         Rs.2.5
//  SGST         Rs.2.5
//  ═══════════════════
//  TOTAL       Rs.105
//  ═══════════════════
//  Payment:      CASH
//
//  Thank you! Visit Again
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ generateThermalBill() in print-helpers.js — untouched
//  ✘ printBill() / printKOT() — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_classic) {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var ClassicTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'classic',
    name:        'Classic Thermal',
    description: 'Standard thermal receipt layout. Matches the current bill format exactly. Default for all printers.',
    phase:       '19',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,   // Plain-text only — no logo in thermal text
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       28,      // Will not render below 28 chars
    maxCharWidth:       80,      // Tested up to 80 chars (112mm)

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  Converts structured billData (from generateBillData()) into a formatted
    //  plain-text receipt string using the Classic layout.
    //
    //  @param {object} billData      — structured bill data (see TemplateRenderer)
    //  @param {object} widthProfile  — from WidthProfiles.getById() shape:
    //                                  { id, charWidth, ... }
    //  @returns {string}             — formatted receipt text ready for printing
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 40;   // 80mm fallback

      // ── Layout primitives ──────────────────────────────────────────────────
      var border = '='.repeat(W);
      var dashes = '-'.repeat(W);

      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var spaces = Math.floor((W - str.length) / 2);
        return ' '.repeat(spaces) + str;
      };

      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      // Word-aware text wrap — returns array of lines
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen;
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity    = billData.identity    || {};
      var meta        = billData.meta        || {};
      var visibility  = billData.visibility  || {};
      var totals      = billData.totals      || {};
      var items       = billData.items       || [];
      var payment     = billData.payment     || {};
      var sequence    = billData.sequence    || {};

      // Identity fields
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F';

      // Meta fields
      var date       = meta.date  || '';
      var time       = meta.time  || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId    || '-';
      var custName   = meta.custName   || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';

      // Visibility flags
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // Totals
      var baseSubtotal     = totals.baseSubtotal     || 0;
      var modifierTotal    = totals.modifierTotal    || 0;
      // [PHASE 25.2] read discountAmt so Classic renders the discount line like Modern/Compact
      var discountAmt      = totals.discountAmt      || 0;
      var gstAmt           = totals.gstAmt           || 0;
      var grandTotal       = totals.grandTotal       || 0;
      var roundDiff        = totals.roundDiff        || 0;
      var gstRate          = totals.gstRate          || 0;
      var hasPrices        = totals.hasPrices        !== false;
      var chargesTotal     = totals.chargesTotal     || 0;   // [CHARGES FIX]
      var chargesList      = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // ── Item lines ─────────────────────────────────────────────────────────
      var AMT_W_CLS = 10; // "Rs.XXXXX" right column width
      var NAME_W_CLS = W - 4 - AMT_W_CLS - 1; // "  Nx " = 4+len(qty) approx; use W-15

      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name = ((item.name || item.item_name || '').trim()) + sizeTag;
        var qty  = item.qty  || 1;
        var mods = Array.isArray(item.modifiers) ? item.modifiers : [];
        var qtyPrefix = '  ' + qty + 'x ';
        var nameMaxW  = Math.max(10, W - qtyPrefix.length - AMT_W_CLS - 1);

        var lines = [];
        if (hasPrices && item.price > 0) {
          var nameWords = wrapText(name, nameMaxW);
          // First line: qty + name[0] + amount
          lines.push(lr(qtyPrefix + nameWords[0], 'Rs.' + (item.price * qty).toFixed(2)));
          // Continuation lines indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push(' '.repeat(qtyPrefix.length) + nameWords[wi]);
          }
        } else {
          var nameWordsFree = wrapText(name, W - qtyPrefix.length);
          lines.push(qtyPrefix + nameWordsFree[0]);
          for (var wj = 1; wj < nameWordsFree.length; wj++) {
            lines.push(' '.repeat(qtyPrefix.length) + nameWordsFree[wj]);
          }
        }

        if (mods.length === 0) return lines.join('\n');

        var modLines = mods.map(function (m) {
          var modLabel = '    + ' + (m.name || '');
          if (hasPrices && parseFloat(m.price) > 0) {
            return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(2));
          }
          return modLabel;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── GST lines ──────────────────────────────────────────────────────────
      var halfGST  = gstRate / 2;
      var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
          lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var modifierLine = (modifierTotal > 0)
        ? lr('  Modifiers', 'Rs.' + modifierTotal.toFixed(2))
        : null;

      // [CHARGES FIX] — per-charge lines
      var chargeLines = [];
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = '  ' + (c.label || c.name || 'Charge');
          var chAmt;
          if (c.chargeType === 'percent') {
            chAmt = Math.round(baseSubtotal * Math.min(c.value, 100) / 100 * 100) / 100;
            chLabel += ' (' + c.value + '%)';
          } else {
            chAmt = c.amount || 0;
          }
          chargeLines.push(lr(chLabel, '+Rs.' + chAmt.toFixed(2)));
        });
      } else if (chargesTotal > 0) {
        chargeLines.push(lr('  Charges', '+Rs.' + chargesTotal.toFixed(2)));
      }

      // [PHASE 25.2] discount line — same pattern as Modern/Compact templates
      var discountLine = (discountAmt > 0)
        ? lr('  Discount', '-Rs.' + discountAmt.toFixed(2))
        : null;

      var roundOffLine = (roundDiff && roundDiff !== 0)
        ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
        : null;

      // ── Reprint label ──────────────────────────────────────────────────────
      var reprintBlock = (function () {
        if (!printLabel) return null;
        if (printLabel === 'PRINT #1') return centre('Print: PRINT #1');
        var _rp = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
        if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
        return dashes + '\n' + centre('*** ' + _rp + ' ***') + '\n' + dashes;
      }());

      // ── Assemble receipt ───────────────────────────────────────────────────
      return [
        '',
        border,
        centre(restaurantName),
        address                      ? centre(address)                : null,
        (showPhone && phone)         ? centre('Tel: ' + phone)        : null,
        (showGST && gstNumber)       ? centre('GSTIN: ' + gstNumber)  : null,
        (showFssai && fssaiNumber)   ? centre('FSSAI: ' + fssaiNumber): null,
        border,
        centre('** TAX INVOICE **'),
        dashes,
        lr('Invoice : ' + invoiceNum, ''),
        lr('Date    : ' + date,       'Table: ' + table),
        lr('Time    : ' + time,       ''),
        (orderId && orderId !== '-' && orderId !== invoiceNum)
          ? lr('Order ID: ' + orderId, '')
          : null,
        reprintBlock,
        custName ? lr('Customer: ' + custName, '') : null,
        (sequence.staffName) ? lr('Staff   : ' + sequence.staffName, '') : null,
        dashes,
        hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
        itemLines,
        dashes,
        lr('  Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        discountLine,
        gstLines,
        roundOffLine,
        border,
        lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,
        lr('  Payment', payment.method || 'Cash'),
        '',
        showFooter ? centre(footerMsg) : null,
        '',
        '',
      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_classic = ClassicTemplate;

  // Auto-register with TemplateRegistry if already loaded
  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(ClassicTemplate);
  }

  console.log('[ClassicTemplate] ✅ Phase 19 loaded — id: classic');

}(window));

/* ── compact-template.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/compact-template.js
//  TableFlow Native POS Printing — Phase 23: Compact Template Implementation
//
//  TEMPLATE: compact
//  ─────────────────────────────────────────────────────────────────────────
//  Compact Thermal layout.
//  Designed for maximum paper efficiency — 15–30% shorter than Classic.
//  Ideal for 58mm printers, fast-service counters, high-volume outlets,
//  and any setup where paper cost or print speed matters.
//
//  DESIGN PRINCIPLES
//  ─────────────────────────────────────────────────────────────────────────
//  • Zero leading/trailing blank lines around sections
//  • Single separator line between all sections (no '=' borders mid-receipt)
//  • Header: name + phone on one line when possible; GSTIN/FSSAI on next
//  • Invoice block: Invoice|Date on line 1; Time|Table on line 2 (no label padding)
//  • "TAX INVOICE" header label omitted — receipt type implied
//  • Items: tight format, no column-header line, minimal indentation
//  • GST: single combined line "GST (5%)  Rs.X" — saves 1 line vs Classic CGST+SGST
//  • Totals: no leading spaces — flush left labels
//  • Total row: single '=' border above only; no second '=' below total
//  • Payment: single inline line "Pay: CASH"
//  • Footer: single centred line, no trailing blank line
//
//  PARITY MATRIX (vs Classic — all fields present)
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Restaurant name, address, phone, GSTIN, FSSAI
//  ✅ Invoice number, order ID (when distinct), date, time, table
//  ✅ Customer name, staff name
//  ✅ Print label (PRINT #1 inline) + full reprint block (REPRINT #N)
//  ✅ Item name, qty, size tag, per-unit price, line total
//  ✅ Modifier lines indented under parent item
//  ✅ Subtotal, modifier total, GST (combined), discount, round-off
//  ✅ Grand total
//  ✅ Payment method
//  ✅ Footer message
//
//  LAYOUT ANATOMY (80mm / 40 chars)
//  ─────────────────────────────────────────────────────────────────────────
//  Restaurant Name  Tel:XXXXXXXX
//  GSTIN: XXXXXXXXXXXXX
//  ────────────────────────────────────────
//  #BILL-001  12/06/25  T-3  08:30PM
//  Ord:ORD-456  Cust:Rahul  Staff:Raj
//  ────────────────────────────────────────
//  2x Paneer Tikka           Rs.480
//    + Extra Cheese           Rs.40
//  1x Butter Naan             Rs.60
//  ────────────────────────────────────────
//  Subtotal                  Rs.580
//  GST (5%)                   Rs.29
//  Discount                  -Rs.20
//  ========================================
//  TOTAL                     Rs.589
//  Pay: CASH
//  ────────────────────────────────────────
//    Thank you! Visit Again
//
//  PAPER REDUCTION vs CLASSIC
//  ─────────────────────────────────────────────────────────────────────────
//  Classic fixed skeleton lines : ~17 (header + separators + totals frame)
//  Compact fixed skeleton lines : ~12
//  Saving (no items/GST/mods)   : 5 lines (~18–20%)
//  With typical order (5 items) : ~20–25% shorter
//
//  WIDTH SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  58mm  → 32 chars  ✅  (default for compact)
//  76mm  → 36 chars  ✅
//  80mm  → 40 chars  ✅
//  112mm → 56 chars  ✅
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ classic-template.js    — untouched
//  ✘ modern-template.js     — untouched
//  ✘ hotel-template.js      — untouched
//  ✘ template-registry.js   — untouched
//  ✘ template-renderer.js   — untouched
//  ✘ print-service.js       — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_compact && global._TF_TEMPLATE_compact._phase === '23') {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var CompactTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'compact',
    name:        'Compact Thermal',
    description: 'Maximum paper efficiency. 15–30% shorter than Classic. Ideal for 58mm printers, fast-service counters, and high-volume outlets.',
    phase:       '23',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:    false,
    supportsColors:  false,
    supportsHTML:    false,
    thermalFriendly: true,
    minCharWidth:    28,
    maxCharWidth:    80,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — canonical billData (from TemplateRenderer)
    //  @param {object} widthProfile  — { id, charWidth, ... } from WidthProfiles
    //  @returns {string}             — formatted receipt text ready for printing
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 32;   // 58mm default — compact is optimised for narrow printers

      // ── Layout primitives ──────────────────────────────────────────────────
      var dashes = '-'.repeat(W);
      var border = '='.repeat(W);

      // Centre a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        return ' '.repeat(Math.floor((W - str.length) / 2)) + str;
      };

      // Left + right aligned on same line, padded to W chars
      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      // Truncate a string to maxLen chars, appending '…' if cut
      var trunc = function (str, maxLen) {
        str = String(str || '');
        if (str.length <= maxLen) return str;
        return str.substring(0, maxLen - 1) + '\u2026';
      };

      // Word-aware text wrap — returns array of lines
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen;
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity   = billData.identity   || {};
      var meta       = billData.meta       || {};
      var visibility = billData.visibility || {};
      var totals     = billData.totals     || {};
      var items      = billData.items      || [];
      var payment    = billData.payment    || {};
      var sequence   = billData.sequence   || {};

      // Identity
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you! Visit Again';

      // Meta
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = meta.table    || '-';
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';

      // Sequence
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';
      var staffName  = sequence.staffName  || '';

      // Visibility
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // Totals
      var baseSubtotal  = totals.baseSubtotal  || 0;
      var modifierTotal = totals.modifierTotal || 0;
      var discountAmt   = totals.discountAmt   || 0;
      var gstAmt        = totals.gstAmt        || 0;
      var grandTotal    = totals.grandTotal    || 0;
      var roundDiff     = totals.roundDiff     || 0;
      var gstRate       = totals.gstRate       || 0;
      var hasPrices     = totals.hasPrices     !== false;
      var chargesTotal  = totals.chargesTotal  || 0;   // [CHARGES FIX]
      var chargesList   = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // ── HEADER BLOCK ───────────────────────────────────────────────────────
      // Strategy: pack as much onto each line as width allows.
      //
      // Line 1: "RestaurantName  Tel:XXXX" when both fit; else name only.
      // Line 2: Address (if present and didn't fit on line 1).
      // Line 3: GSTIN (conditional).
      // Line 4: FSSAI (conditional).
      //
      // Rule: no borders wrapping the header — just a single dashes below it.

      var nameStr  = restaurantName;
      var phoneStr = (showPhone && phone) ? 'Tel:' + phone : '';

      // Try to fit name + phone on one line (separated by two spaces)
      var headerLine1, headerLine2;
      if (phoneStr && (nameStr.length + 2 + phoneStr.length) <= W) {
        headerLine1 = lr(nameStr, phoneStr);
        headerLine2 = address ? centre(address) : null;
      } else {
        headerLine1 = centre(nameStr);
        // If phone didn't fit alongside name, show address + phone together if possible
        if (phoneStr && address) {
          var addrPhone = address + '  ' + phoneStr;
          headerLine2 = addrPhone.length <= W
            ? centre(addrPhone)
            : centre(address);
          // Phone on its own line only if address+phone didn't fit
          if (addrPhone.length > W) {
            headerLine2 = centre(address);
          }
        } else if (phoneStr) {
          headerLine2 = centre(phoneStr);
        } else if (address) {
          headerLine2 = centre(address);
        } else {
          headerLine2 = null;
        }
      }

      // ── INVOICE / META BLOCK ───────────────────────────────────────────────
      // Compact packs invoice info densely:
      //
      //   Line 1: "#INV-001  12/06/25  T-3  08:30PM"
      //           (invoice# + date + table + time — all on one row)
      //           Falls back to two lines if width is tight (W < 36).
      //
      //   Line 2 (optional): "Ord:ORD-456  Cust:Rahul  Staff:Raj"
      //                       shown only when any of those fields is present
      //                       and orderId differs from invoiceNum.
      //
      // This entire block replaces the 3 classic lines:
      //   lr('Invoice : ' + invoiceNum, date)
      //   lr('Time    : ' + time, 'Table: ' + table)
      //   (orderId line)
      // ... saving 1–2 lines.

      var showOrderId = (orderId && orderId !== '-' && orderId !== invoiceNum);

      // Build meta line 1
      // Format: "#INVOICE  DD/MM/YY  T-X  HH:MMAM"
      // Time shortened: remove space before AM/PM if possible (saves 1 char)
      var shortTime = time.replace(/\s*(AM|PM)/i, function (m, p) { return p.toUpperCase(); });
      var metaL1;
      if (W >= 36) {
        // Wide enough: all 4 tokens on one line
        var metaFull = '#' + invoiceNum + '  ' + date + '  T:' + table + '  ' + shortTime;
        metaL1 = metaFull.length <= W
          ? metaFull
          : lr('#' + invoiceNum, date + '  T:' + table);
      } else {
        // Narrow (58mm / 32 chars): two dedicated lines
        metaL1 = lr('#' + invoiceNum, date);
      }

      // Meta line 2 (narrow only) — time + table
      var metaL2_narrow = (W < 36)
        ? lr(shortTime, 'T:' + table)
        : null;

      // Order ID: always on its own full line (never truncated).
      // Cust + Staff: shared line if they fit; else separate lines.
      // OLD: all 3 packed onto one line → Order ID got cut by Cust name.
      // NEW: Order ID = dedicated line, Cust/Staff = separate line(s).

      var detailLineOrd = showOrderId ? ('Ord: ' + orderId) : null;

      var detailLine = null;
      if (custName || staffName) {
        var custPart  = custName  ? 'Cust:' + custName  : '';
        var staffPart = staffName ? 'Staff:' + staffName : '';
        var combined  = [custPart, staffPart].filter(Boolean).join('  ');
        if (combined.length <= W) {
          detailLine = combined;
        } else {
          detailLine = [custPart, staffPart].filter(Boolean).join('\n');
        }
      }

      // ── PRINT LABEL / REPRINT BLOCK ────────────────────────────────────────
      // PRINT #1  → quiet inline label on detail line suffix (no extra line cost)
      // REPRINT # → one separator + centred label + separator  (2-line block)
      var printLabelInline = null;   // Appended to detail line
      var reprintBlock     = null;   // Full block for reprints

      if (printLabel) {
        if (printLabel === 'PRINT #1') {
          // Show as minimal inline suffix — no extra line
          printLabelInline = '[P#1]';
        } else {
          // Normalise to REPRINT #N
          var _rp = printLabel
            .replace(/^PRINT\s+#/i, 'REPRINT #')
            .replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
          reprintBlock = centre('* ' + _rp + ' *');
        }
      }

      // Append print label inline to detailLine (or create detail line if absent)
      if (printLabelInline) {
        if (detailLine) {
          var withLabel = detailLine + '  ' + printLabelInline;
          detailLine = withLabel.length <= W ? withLabel : detailLine;
        } else {
          detailLine = printLabelInline;
        }
      }

      // ── ITEM LINES ─────────────────────────────────────────────────────────
      // Format:  "2x Item Name          Rs.480"
      //   Qty col : "Nx " (3 chars + space)
      //   Amt col : "Rs.XXXX" right-aligned (6–9 chars depending on W)
      //   Name col: remainder
      //
      // Modifiers indented 2 spaces, prefixed "+ "
      //   "  + Extra Cheese       Rs.40"

      var AMT_COL  = W <= 32 ? 7 : (W <= 40 ? 8 : 10);
      var QTY_COL  = 3;   // "2x " — fixed
      var NAME_COL = W - QTY_COL - 1 - AMT_COL;  // -1 for gap before amount

      var fmtAmt = function (n) {
        var s = 'Rs.' + n.toFixed(0);
        return s.length < AMT_COL
          ? ' '.repeat(AMT_COL - s.length) + s
          : s;
      };

      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? '(' + item.size + ')' : '';
        var rawName = ((item.name || item.item_name || '').trim());
        var name    = sizeTag ? rawName + ' ' + sizeTag : rawName;
        var qty     = item.qty || 1;
        var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

        // Qty prefix: "2x "
        var qtyStr  = qty + 'x ';

        // Wrap item name instead of truncating
        var nameWords = wrapText(name, NAME_COL);

        var lines = [];
        if (hasPrices && item.price > 0) {
          // First line: qty + name[0] padded + amount
          var firstNamePad = (nameWords[0] + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
          lines.push(qtyStr + firstNamePad + ' ' + fmtAmt(item.price * qty));
          // Continuation lines: indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push(' '.repeat(QTY_COL) + nameWords[wi]);
          }
        } else {
          lines.push(qtyStr + nameWords[0]);
          for (var wj = 1; wj < nameWords.length; wj++) {
            lines.push(' '.repeat(QTY_COL) + nameWords[wj]);
          }
        }

        if (mods.length === 0) return lines.join('\n');

        // Modifier lines: "  + ModName         Rs.XX"
        var MOD_AMT_COL  = AMT_COL;
        var MOD_NAME_COL = W - 4 - 1 - MOD_AMT_COL; // "  + " = 4 chars

        var modLines = mods.map(function (m) {
          var mName    = (m.name || '').trim();
          var mNameDisp = trunc(mName, MOD_NAME_COL);
          var mNamePad  = (mNameDisp + ' '.repeat(MOD_NAME_COL)).substring(0, MOD_NAME_COL);

          if (hasPrices && parseFloat(m.price) > 0) {
            return '  + ' + mNamePad + ' ' + fmtAmt(parseFloat(m.price));
          }
          return '  + ' + mName;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── TOTALS LINES ───────────────────────────────────────────────────────
      // Single GST line (saves 1 line vs Classic's CGST + SGST).
      // Discount line support (parity with Modern).
      // No leading spaces on label — flush left.

      var gstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('GST (' + gstRate.toFixed(1) + '%)', 'Rs.' + gstAmt.toFixed(2))
        : null;

      var modifierLine = (modifierTotal > 0)
        ? lr('Modifiers', 'Rs.' + modifierTotal.toFixed(2))
        : null;

      // [CHARGES FIX] — per-charge lines
      var chargeLines = [];
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = (c.label || c.name || 'Charge');
          var chAmt;
          if (c.chargeType === 'percent') {
            chAmt = Math.round(baseSubtotal * Math.min(c.value, 100) / 100 * 100) / 100;
            chLabel += ' (' + c.value + '%)';
          } else {
            chAmt = c.amount || 0;
          }
          chargeLines.push(lr(chLabel, '+Rs.' + chAmt.toFixed(2)));
        });
      } else if (chargesTotal > 0) {
        chargeLines.push(lr('Charges', '+Rs.' + chargesTotal.toFixed(2)));
      }

      var discountLine = (discountAmt && discountAmt > 0)
        ? lr('Discount', '-Rs.' + discountAmt.toFixed(2))
        : null;

      var roundOffLine = (roundDiff && roundDiff !== 0)
        ? lr('Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
        : null;

      // ── ASSEMBLE ───────────────────────────────────────────────────────────
      return [

        // ── RESTAURANT HEADER ───────────────────────────────────────────────
        headerLine1,
        headerLine2,
        (showGST && gstNumber)     ? centre('GST:' + gstNumber)   : null,
        (showFssai && fssaiNumber) ? centre('FSSAI:' + fssaiNumber) : null,
        dashes,

        // ── INVOICE META ────────────────────────────────────────────────────
        metaL1,
        metaL2_narrow,
        detailLineOrd,
        detailLine,
        reprintBlock,
        dashes,

        // ── ITEMS ───────────────────────────────────────────────────────────
        itemLines,
        dashes,

        // ── TOTALS ──────────────────────────────────────────────────────────
        lr('Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        gstLine,
        discountLine,
        roundOffLine,
        border,

        // ── GRAND TOTAL ─────────────────────────────────────────────────────
        lr('TOTAL', 'Rs.' + grandTotal.toFixed(2)),

        // ── PAYMENT ─────────────────────────────────────────────────────────
        'Pay: ' + (payment.method || 'Cash').toUpperCase(),

        // ── FOOTER ──────────────────────────────────────────────────────────
        showFooter ? dashes : null,
        showFooter ? centre(footerMsg) : null,

      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_compact = CompactTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(CompactTemplate);
  }

  console.log('[CompactTemplate] \u2705 Phase 23 loaded \u2014 id: compact (paper-saving, full parity)');

}(window));

/* ── modern-template.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/modern-template.js
//  TableFlow Native POS Printing — Phase 22.1: Modern Template Parity Fix
//
//  TEMPLATE: modern
//  ─────────────────────────────────────────────────────────────────────────
//  Modern Thermal layout.
//  Clean, structured receipt with clear visual hierarchy.
//  Suitable for restaurants, cafes, cloud kitchens, and contemporary QSRs.
//
//  DIFFERENCES FROM CLASSIC (Phase 22)
//  ─────────────────────────────────────────────────────────────────────────
//  • Header: restaurant name UPPERCASE + centered; GSTIN below name
//  • No "** TAX INVOICE **" label — title implied by layout
//  • Invoice meta block: label-aligned rows (Invoice / Date / Time / Table)
//  • Customer block: separated with its own dashes section
//  • Items: 3-column header (Qty | Item | Amount) with column alignment
//  • Modifier lines indented under parent item, prefixed with "+"
//  • Discount line support (labeled "Discount")
//  • GST: labeled "CGST" / "SGST" without percentage in label (shown in value)
//  • Total section: double-border above + below "GRAND TOTAL" (all caps)
//  • Payment: "Payment : METHOD" on its own line inside border block
//  • Footer: centered inside double border
//
//  LAYOUT ANATOMY (80mm / 40 chars)
//  ─────────────────────────────────────────────────────────────────────────
//  ════════════════════════════════════════
//        RESTAURANT NAME
//        GSTIN: XXXXXXXX
//  ════════════════════════════════════════
//  Invoice : BILL-2025-001
//  Date    : 03/06/2026
//  Time    : 08:45 PM
//  Table   : T1
//  ────────────────────────────────────────
//  Customer : Rahul
//  ────────────────────────────────────────
//  Qty  Item                       Amount
//  2x   Paneer Tikka               Rs.480
//       + Extra Cheese               Rs.40
//  1x   Butter Naan                 Rs.60
//  ────────────────────────────────────────
//  Subtotal                        Rs.620
//  CGST (2.5%)                     Rs.15.50
//  SGST (2.5%)                     Rs.15.50
//  Discount                        -Rs.50
//  ────────────────────────────────────────
//  ════════════════════════════════════════
//  GRAND TOTAL                     Rs.651
//  ════════════════════════════════════════
//  Payment : Cash
//  ════════════════════════════════════════
//        Thank You For Visiting
//  ════════════════════════════════════════
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ classic-template.js — untouched
//  ✘ template-registry.js — untouched
//  ✘ template-renderer.js — untouched
//  ✘ print-service.js — untouched
//  ✘ Any printer transport or queue logic
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_modern && global._TF_TEMPLATE_modern._phase === '22.1') {
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var ModernTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'modern',
    name:        'Modern Thermal',
    description: 'Clean structured layout with label-aligned invoice details and a bold GRAND TOTAL block. Ideal for restaurants, cafes, and cloud kitchens.',
    phase:       '22.1',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       28,
    maxCharWidth:       80,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — structured bill data
    //  @param {object} widthProfile  — { id, charWidth, ... }
    //  @returns {string}             — formatted receipt text
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 40;   // 80mm fallback

      // ── Layout primitives ──────────────────────────────────────────────────
      var border = '='.repeat(W);
      var dashes = '-'.repeat(W);

      // Center a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var spaces = Math.floor((W - str.length) / 2);
        return ' '.repeat(spaces) + str;
      };

      // Left + Right aligned on same line, padded to W chars
      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var total = left.length + right.length;
        if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(W - total) + right;
      };

      // Word-aware text wrap — returns array of lines
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen;
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // Label row: "Label   : Value" — label padded to fixed width for alignment
      // labelW controls the label column width (auto-fit to W)
      var LABEL_W = W <= 32 ? 7 : 8;
      var labelVal = function (label, value) {
        var pad = (label + '        ').substring(0, LABEL_W);
        return pad + ': ' + (value || '-');
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity    = billData.identity    || {};
      var meta        = billData.meta        || {};
      var visibility  = billData.visibility  || {};
      var totals      = billData.totals      || {};
      var items       = billData.items       || [];
      var payment     = billData.payment     || {};
      var sequence    = billData.sequence    || {};

      // Identity
      var restaurantName = identity.restaurantName || 'RESTAURANT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank You For Visiting';

      // Meta
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';
      var staffName  = sequence.staffName  || '';

      // Visibility
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // Totals
      var baseSubtotal  = totals.baseSubtotal  || 0;
      var modifierTotal = totals.modifierTotal || 0;
      var discountAmt   = totals.discountAmt   || 0;
      var gstAmt        = totals.gstAmt        || 0;
      var grandTotal    = totals.grandTotal    || 0;
      var roundDiff     = totals.roundDiff     || 0;
      var gstRate       = totals.gstRate       || 0;
      var hasPrices     = totals.hasPrices     !== false;
      var chargesTotal  = totals.chargesTotal  || 0;   // [CHARGES FIX]
      var chargesList   = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // ── Item column widths ─────────────────────────────────────────────────
      // Layout: "Qty  Item...          Amount"
      // Qty col: 4 chars ("2x  "), Amount col: dynamic based on W
      var QTY_COL  = 4;                          // "2x  "
      var AMT_COL  = W <= 32 ? 7 : 9;           // "Rs.XXXX" / "Rs.XXXXXX"
      var NAME_COL = W - QTY_COL - AMT_COL - 1; // remaining - 1 gap

      // itemLine — builds a single formatted item row (used for header)
      var itemLine = function (qtyStr, nameStr, amtStr) {
        var name = nameStr.length > NAME_COL
          ? nameStr.substring(0, NAME_COL - 1) + '…'
          : nameStr;
        var namePadded = (name + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
        var qty = (qtyStr + '    ').substring(0, QTY_COL);
        var amt = amtStr || '';
        if (amt.length < AMT_COL) amt = ' '.repeat(AMT_COL - amt.length) + amt;
        return qty + namePadded + ' ' + amt;
      };

      // Column header
      var itemHeader = hasPrices
        ? itemLine('Qty', 'Item', 'Amount')
        : itemLine('Qty', 'Item', '');

      // ── Item lines ─────────────────────────────────────────────────────────
      var itemLines = items.map(function (item) {
        var sizeTag = item.size ? ' (' + item.size + ')' : '';
        var name    = ((item.name || item.item_name || '').trim()) + sizeTag;
        var qty     = item.qty || 1;
        var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

        var qtyStr = (qty + 'x' + '    ').substring(0, QTY_COL);
        var amtStr = (hasPrices && item.price > 0)
          ? 'Rs.' + (item.price * qty).toFixed(0)
          : '';
        var amtFormatted = amtStr;
        if (amtFormatted.length < AMT_COL) amtFormatted = ' '.repeat(AMT_COL - amtFormatted.length) + amtFormatted;

        // Wrap name across multiple lines
        var nameWords = wrapText(name, NAME_COL);
        var lines = [];

        // First line: qty + name[0] padded + amount
        var firstNamePad = (nameWords[0] + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
        lines.push(qtyStr + firstNamePad + ' ' + amtFormatted);

        // Continuation lines: indented by QTY_COL, no amount
        for (var wi = 1; wi < nameWords.length; wi++) {
          lines.push(' '.repeat(QTY_COL) + nameWords[wi]);
        }

        if (mods.length === 0) return lines.join('\n');

        // Modifier lines — indented under parent
        var modLines = mods.map(function (m) {
          var modName = '+ ' + (m.name || '');
          var modAmt  = (hasPrices && parseFloat(m.price) > 0)
            ? 'Rs.' + parseFloat(m.price).toFixed(0)
            : '';
          var indent  = ' '.repeat(QTY_COL);
          var mName   = modName.length > NAME_COL
            ? modName.substring(0, NAME_COL - 1) + '…'
            : modName;
          var mNamePad = (mName + ' '.repeat(NAME_COL)).substring(0, NAME_COL);
          var mAmt    = modAmt;
          if (mAmt.length < AMT_COL) mAmt = ' '.repeat(AMT_COL - mAmt.length) + mAmt;
          return indent + mNamePad + ' ' + mAmt;
        });

        return lines.concat(modLines).join('\n');
      }).join('\n');

      // ── Totals section ─────────────────────────────────────────────────────
      var halfGST = gstRate / 2;

      var cgstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var sgstLine = (showGST && gstRate > 0 && gstAmt > 0)
        ? lr('SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
        : null;

      var modifierLine = (modifierTotal > 0)
        ? lr('Modifiers', 'Rs.' + modifierTotal.toFixed(2))
        : null;

      // [CHARGES FIX] — per-charge lines
      var chargeLines = [];
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = (c.label || c.name || 'Charge');
          var chAmt;
          if (c.chargeType === 'percent') {
            chAmt = Math.round(baseSubtotal * Math.min(c.value, 100) / 100 * 100) / 100;
            chLabel += ' (' + c.value + '%)';
          } else {
            chAmt = c.amount || 0;
          }
          chargeLines.push(lr(chLabel, '+Rs.' + chAmt.toFixed(2)));
        });
      } else if (chargesTotal > 0) {
        chargeLines.push(lr('Charges', '+Rs.' + chargesTotal.toFixed(2)));
      }

      var discountLine = (discountAmt && discountAmt > 0)
        ? lr('Discount', '-Rs.' + discountAmt.toFixed(2))
        : null;

      var roundOffLine = (roundDiff && roundDiff !== 0)
        ? lr('Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
        : null;

      // ── Order ID — shown when distinct from invoiceNum (same rule as Classic) ─
      var showOrderId = (orderId && orderId !== '-' && orderId !== invoiceNum);

      // ── Print / Reprint label ──────────────────────────────────────────────
      //  PRINT #1  → show inline label only (no separator block)
      //  PRINT #2+ → show full reprint block with dashes (same data as Classic)
      var printLabelLine  = null;   // inline label for first print
      var reprintBlock    = null;   // full block for reprints

      if (printLabel) {
        if (printLabel === 'PRINT #1') {
          // First print — show as a quiet inline label (presentation differs from Classic;
          // Classic uses centre(), Modern keeps it in the label-aligned invoice block)
          printLabelLine = labelVal('Print', 'PRINT #1');
        } else {
          // Reprint — normalise label then show as a prominent centred block
          var _rp = printLabel
            .replace(/^PRINT\s+#/i, 'REPRINT #')
            .replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (_rp.indexOf('REPRINT') === -1) _rp = 'REPRINT ' + printLabel;
          reprintBlock = dashes + '\n' + centre('[ ' + _rp + ' ]') + '\n' + dashes;
        }
      }

      // ── Header info lines ──────────────────────────────────────────────────
      // Address + phone: if both present, show address centered then phone centered
      // If W is wide enough (>=40), show them on one line lr()
      var addrLine = address ? centre(address) : null;
      var phoneLine = (showPhone && phone) ? centre('Tel: ' + phone) : null;
      if (address && showPhone && phone && W >= 36) {
        addrLine  = centre(address + '  |  Tel: ' + phone);
        phoneLine = null;
      }

      // ── Customer / Staff block ─────────────────────────────────────────────
      var hasCustBlock = !!(custName || staffName);
      var custLine   = custName  ? labelVal('Customer', custName)  : null;
      var staffLine  = staffName ? labelVal('Staff', staffName)    : null;

      // ── Assemble ───────────────────────────────────────────────────────────
      return [

        // ── RESTAURANT HEADER ─────────────────────────────────────────────
        '',
        border,
        centre(restaurantName.toUpperCase()),
        addrLine,
        phoneLine,
        (showGST && gstNumber)     ? centre('GSTIN: ' + gstNumber)   : null,
        (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber) : null,
        border,

        // ── INVOICE DETAILS ───────────────────────────────────────────────
        labelVal('Invoice', invoiceNum),
        labelVal('Date', date),
        labelVal('Time', time),
        labelVal('Table', table),
        showOrderId  ? labelVal('Order ID', orderId)  : null,
        printLabelLine,

        // ── REPRINT ───────────────────────────────────────────────────────
        reprintBlock,

        // ── CUSTOMER / STAFF ─────────────────────────────────────────────
        hasCustBlock ? dashes : null,
        custLine,
        staffLine,

        // ── ITEMS ─────────────────────────────────────────────────────────
        dashes,
        itemHeader,
        dashes,
        itemLines,
        dashes,

        // ── TOTALS ────────────────────────────────────────────────────────
        lr('Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
        modifierLine,
        chargeLines.length > 0 ? chargeLines.join('\n') : null,
        cgstLine,
        sgstLine,
        discountLine,
        roundOffLine,

        // ── GRAND TOTAL ───────────────────────────────────────────────────
        dashes,
        border,
        lr('GRAND TOTAL', 'Rs.' + grandTotal.toFixed(2)),
        border,

        // ── PAYMENT ───────────────────────────────────────────────────────
        labelVal('Payment', (payment.method || 'Cash').toUpperCase()),
        border,

        // ── FOOTER ────────────────────────────────────────────────────────
        showFooter ? centre(footerMsg) : null,
        showFooter ? border : null,
        '',

      ].filter(function (l) { return l !== null; }).join('\n');
    },

  };

  // ─── Register ─────────────────────────────────────────────────────────────
  global._TF_TEMPLATE_modern = ModernTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(ModernTemplate);
  }

  console.log('[ModernTemplate] ✅ Phase 22.1 loaded — id: modern (parity fix: Order ID + Print Label restored)');

}(window));

/* ── hotel-template.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/hotel-template.js
//  TableFlow Native POS Printing — Phase 24: Hotel Template
//
//  TEMPLATE: hotel
//  ─────────────────────────────────────────────────────────────────────────
//  Premium Invoice layout for Hotels, Resorts, Banquet Services,
//  Room Service, and Corporate Billing.
//
//  DESIGN PHILOSOPHY
//  ─────────────────────────────────────────────────────────────────────────
//  This template is NOT a reskin of Classic. It is a formal invoice.
//  Every structural decision is driven by professional invoice conventions:
//
//    ● Sections are clearly labeled with uppercase section headers
//    ● A thin-line separator (─) is used for internal divisions
//    ● A thick-line separator (═) is used for major section boundaries
//    ● Item table has explicit column headers: QTY · DESCRIPTION · AMOUNT
//    ● Unit rate is shown separately from line total (hotel billing standard)
//    ● GST is broken into CGST + SGST with rates labeled
//    ● Grand Total has its own heavy-bordered block
//    ● Payment block is labeled as "SETTLEMENT DETAILS"
//    ● Footer is formal: centered, lowercase, wide-margin
//
//  FUTURE HOTEL DATA SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  The render() function already reads from billData._raw for:
//    guestName   — override for custName in hotel context
//    roomNumber  — room assignment (hide gracefully if absent)
//    checkIn     — check-in date string
//    checkOut    — check-out date string
//    folioNumber — hotel-specific folio/booking reference
//    paxCount    — number of guests/covers
//  When these fields are absent, their rows are silently hidden.
//  No redesign needed when the data contract is extended.
//
//  WIDTH SUPPORT
//  ─────────────────────────────────────────────────────────────────────────
//  57mm  (charWidth 30) — minimal but functional; section headers abbreviated
//  58mm  (charWidth 32) — compact hotel receipt
//  76mm  (charWidth 40) — kitchen impact / dot-matrix copy
//  80mm  (charWidth 42) — primary target; full layout
//  112mm (charWidth 56) — luxury format; maximum information density
//
//  PARITY CHECKLIST
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Invoice Number        ✅ Order ID
//  ✅ Date / Time           ✅ Print Label (reprint handling)
//  ✅ Customer / Guest Name ✅ Staff Name
//  ✅ Table                 ✅ GST (CGST + SGST breakdown)
//  ✅ Discount              ✅ Modifiers
//  ✅ Round Off             ✅ Payment Method
//  ✅ Footer Message        ✅ GSTIN / FSSAI / Phone
//  ✅ hasPrices flag        ✅ No-price (KOT-style) mode
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ Classic Template  ✘ Modern Template  ✘ Compact Template
//  ✘ Template Renderer ✘ Template Registry
//  ✘ PrinterEngine / PrintService / print-helpers.js
//  ✘ Any localStorage keys or BCM storage
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global._TF_TEMPLATE_hotel) return;

  // ══════════════════════════════════════════════════════════════════════════
  //  TEMPLATE DEFINITION
  // ══════════════════════════════════════════════════════════════════════════

  var HotelTemplate = {

    // ── Identity ─────────────────────────────────────────────────────────────
    id:          'hotel',
    name:        'Hotel Invoice',
    description: 'Premium invoice layout for hotels, resorts, banquet halls, room service, and corporate billing. Formal, sectioned, professional.',
    phase:       '24',

    // ── Capability flags ─────────────────────────────────────────────────────
    supportsLogo:       false,
    supportsColors:     false,
    supportsHTML:       false,
    thermalFriendly:    true,
    minCharWidth:       30,
    maxCharWidth:       112,

    // ══════════════════════════════════════════════════════════════════════════
    //  render(billData, widthProfile)
    //
    //  @param {object} billData      — canonical billData from TemplateRenderer
    //  @param {object} widthProfile  — from WidthProfiles.getById()
    //  @returns {string}             — formatted invoice text
    // ══════════════════════════════════════════════════════════════════════════
    render: function (billData, widthProfile) {

      // ── Width resolution ───────────────────────────────────────────────────
      var W = (widthProfile && typeof widthProfile.charWidth === 'number')
        ? widthProfile.charWidth
        : 42;   // 80mm primary target

      // ── Width-adaptive label column ────────────────────────────────────────
      // For narrow prints (≤32 chars), shorten the label column to 10.
      // For mid-range (33–45), use 13. For wide (>45), use 15.
      var LABEL_W = W <= 32 ? 10 : W <= 45 ? 13 : 15;

      // ── Width-adaptive item column widths ──────────────────────────────────
      // QTY is always 4 chars. AMT is 10 chars for wide, 8 for narrow.
      var AMT_W   = W <= 32 ? 8 : 10;
      var QTY_W   = 4;
      var ITEM_W  = W - QTY_W - AMT_W - 2;   // 2 = spacers between columns

      // ── Layout primitives ──────────────────────────────────────────────────
      var heavy  = '='.repeat(W);
      var light  = '-'.repeat(W);
      var dotted = '.'.repeat(W);

      // Centre a string within W
      var centre = function (str) {
        str = String(str || '');
        if (str.length >= W) return str.substring(0, W);
        var pad = Math.floor((W - str.length) / 2);
        return ' '.repeat(pad) + str;
      };

      // Left-right justified line, padded to W
      var lr = function (left, right) {
        left  = String(left  || '');
        right = String(right || '');
        var gap = W - left.length - right.length;
        if (gap <= 0) return left.substring(0, W - right.length - 1) + ' ' + right;
        return left + ' '.repeat(gap) + right;
      };

      // Label–value row: "LABEL          : value"
      // Label is padded to LABEL_W, then ': ', then value
      var lv = function (label, value, labelW) {
        labelW = labelW || LABEL_W;
        var paddedLabel = (String(label || '') + ' '.repeat(labelW)).substring(0, labelW);
        return paddedLabel + ': ' + String(value || '');
      };

      // Section header: uppercase, centered, with surrounding light lines
      var sectionHeader = function (title) {
        return light + '\n' + centre(title.toUpperCase()) + '\n' + light;
      };

      // Truncate a string to maxLen, appending '…' if cut
      var trunc = function (str, maxLen) {
        str = String(str || '');
        if (str.length <= maxLen) return str;
        return str.substring(0, maxLen - 1) + '\u2026';
      };

      // Wrap a string into multiple lines of maxLen each (word-aware).
      // Returns an array of line strings.
      var wrapText = function (str, maxLen) {
        str = String(str || '').trim();
        if (!maxLen || maxLen < 1) maxLen = 20;
        if (str.length <= maxLen) return [str];
        var lines = [];
        while (str.length > maxLen) {
          var breakAt = str.lastIndexOf(' ', maxLen);
          if (breakAt <= 0) breakAt = maxLen; // hard break if no space
          lines.push(str.substring(0, breakAt).replace(/\s+$/, ''));
          str = str.substring(breakAt).replace(/^\s+/, '');
        }
        if (str.length > 0) lines.push(str);
        return lines;
      };

      // Right-align a string within a fixed column width.
      // NOTE: never truncates from the left — if str exceeds width, return as-is.
      // lr() will adjust the left column to compensate.
      var rAlign = function (str, width) {
        str = String(str || '');
        if (str.length >= width) return str;
        return ' '.repeat(width - str.length) + str;
      };

      // ── Destructure billData ───────────────────────────────────────────────
      var identity   = billData.identity   || {};
      var meta       = billData.meta       || {};
      var visibility = billData.visibility || {};
      var totals     = billData.totals     || {};
      var items      = billData.items      || [];
      var payment    = billData.payment    || {};
      var sequence   = billData.sequence   || {};
      var raw        = billData._raw       || {};

      // ── Identity fields ────────────────────────────────────────────────────
      var restaurantName = identity.restaurantName || 'ESTABLISHMENT';
      var address        = identity.address        || '';
      var phone          = identity.phone          || '';
      var gstNumber      = identity.gstNumber      || '';
      var fssaiNumber    = identity.fssaiNumber    || '';
      var footerMsg      = identity.footerMsg      || 'Thank you for your patronage.';

      // ── Meta / sequence fields ─────────────────────────────────────────────
      var date       = meta.date     || '';
      var time       = meta.time     || '';
      var table      = (meta.table === 'Takeaway' || !meta.table) ? 'Dine In' : meta.table;
      var orderId    = meta.orderId  || '-';
      var custName   = meta.custName || '';
      var invoiceNum = sequence.invoiceNum || orderId;
      var printLabel = sequence.printLabel || '';
      var staffName  = sequence.staffName  || raw.staffName || '';

      // ── Future hotel fields (from _raw; hidden when absent) ────────────────
      var guestName   = raw.guestName   || '';   // overrides custName in hotel context
      var roomNumber  = raw.roomNumber  || '';
      var checkIn     = raw.checkIn     || '';
      var checkOut    = raw.checkOut    || '';
      var folioNumber = raw.folioNumber || '';
      var paxCount    = raw.paxCount    ? String(raw.paxCount) : '';

      // Resolve display name: hotel guest name takes priority over order custName
      var displayGuest = guestName || custName;

      // ── Visibility flags ───────────────────────────────────────────────────
      var showGST    = visibility.showGST    !== false;
      var showPhone  = visibility.showPhone  !== false;
      var showFssai  = !!visibility.showFssai;
      var showFooter = visibility.showFooter !== false;

      // ── Totals ─────────────────────────────────────────────────────────────
      var baseSubtotal  = totals.baseSubtotal  || 0;
      var modifierTotal = totals.modifierTotal || 0;
      var gstAmt        = totals.gstAmt        || 0;
      var grandTotal    = totals.grandTotal    || 0;
      var roundDiff     = totals.roundDiff     || 0;
      var gstRate       = totals.gstRate       || 0;
      var hasPrices     = totals.hasPrices     !== false;
      var chargesTotal  = totals.chargesTotal  || 0;   // [CHARGES FIX]
      var chargesList   = Array.isArray(totals.chargesList) ? totals.chargesList : [];  // [CHARGES FIX]

      // [PHASE 25.2] prefer totals.discountAmt (canonical snapshot); fall back to _raw for legacy callers
      var discountAmt   = parseFloat(totals.discountAmt || raw.discountAmt || raw.discount || 0) || 0;

      // ── SECTION A: LETTERHEAD ──────────────────────────────────────────────
      var letterheadLines = [
        '',
        heavy,
        centre(restaurantName.toUpperCase()),
      ];
      if (address)                    letterheadLines.push(centre(address));
      if (showPhone && phone)         letterheadLines.push(centre('Tel: ' + phone));
      if (showGST && gstNumber)       letterheadLines.push(centre('GSTIN: ' + gstNumber));
      if (showFssai && fssaiNumber)   letterheadLines.push(centre('FSSAI: ' + fssaiNumber));
      letterheadLines.push(heavy);
      letterheadLines.push(centre('TAX INVOICE'));
      letterheadLines.push(heavy);

      // ── SECTION B: INVOICE REFERENCE ──────────────────────────────────────
      var invoiceRefLines = [
        sectionHeader('Invoice Details'),
        lv('Invoice No', invoiceNum),
      ];
      if (orderId && orderId !== '-' && orderId !== invoiceNum) {
        invoiceRefLines.push(lv('Order ID', orderId));
      }
      if (folioNumber) {
        invoiceRefLines.push(lv('Folio No', folioNumber));
      }
      invoiceRefLines.push(lv('Date', date));
      invoiceRefLines.push(lv('Time', time));

      // Print / Reprint label block — PRINT #1 shown too (hotel formal style)
      if (printLabel) {
        var reprintTag;
        if (printLabel === 'PRINT #1') {
          reprintTag = 'PRINT #1';
        } else {
          reprintTag = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
          if (reprintTag.indexOf('REPRINT') === -1) reprintTag = 'REPRINT ' + printLabel;
        }
        invoiceRefLines.push(light);
        invoiceRefLines.push(centre('[ ' + reprintTag.toUpperCase() + ' ]'));
      }

      // ── SECTION C: GUEST / TABLE DETAILS ──────────────────────────────────
      var guestLines = [sectionHeader('Guest Details')];
      var hasGuestSection = false;

      if (displayGuest) {
        guestLines.push(lv('Guest', displayGuest));
        hasGuestSection = true;
      }
      if (roomNumber) {
        guestLines.push(lv('Room', roomNumber));
        hasGuestSection = true;
      }
      if (checkIn) {
        guestLines.push(lv('Check-in', checkIn));
        hasGuestSection = true;
      }
      if (checkOut) {
        guestLines.push(lv('Check-out', checkOut));
        hasGuestSection = true;
      }
      if (paxCount) {
        guestLines.push(lv('Covers', paxCount));
        hasGuestSection = true;
      }
      // Table is always shown
      guestLines.push(lv('Table', table));
      hasGuestSection = true;

      if (staffName) {
        guestLines.push(lv('Served by', staffName));
      }

      // ── SECTION D: ITEM TABLE ──────────────────────────────────────────────
      // Column header line: QTY  DESCRIPTION             AMOUNT
      var itemTableLines = [sectionHeader('Item Details')];

      if (hasPrices) {
        var colHeader = 'QTY' + ' '.repeat(QTY_W - 3 + 1)
          + trunc('DESCRIPTION', ITEM_W)
          + ' '.repeat(Math.max(0, ITEM_W - Math.min(11, ITEM_W)))
          + rAlign('AMOUNT', AMT_W);
        // Use a simple lr approach for column header
        itemTableLines.push(lr(
          'QTY  ' + trunc('DESCRIPTION', ITEM_W),
          rAlign('AMOUNT', AMT_W)
        ));
      } else {
        itemTableLines.push('QTY  ITEMS');
      }
      itemTableLines.push(dotted);

      // Item rows
      var itemBodyLines = items.map(function (item) {
        var name = (item.name || '').trim();
        var qty  = item.qty || 1;
        var mods = Array.isArray(item.modifiers) ? item.modifiers : [];

        var lines = [];

        if (hasPrices && item.price > 0) {
          var lineTotal = (item.price * qty);
          var amtStr    = 'Rs.' + lineTotal.toFixed(2);

          // Main item line: qty + name (wrapped) left, total right
          var nameWords = wrapText(name, ITEM_W);
          // First line gets the amount
          lines.push(lr(qty + 'x  ' + nameWords[0], rAlign(amtStr, AMT_W)));
          // Continuation lines — indented, no amount
          for (var wi = 1; wi < nameWords.length; wi++) {
            lines.push('     ' + nameWords[wi]);
          }

          // Unit rate annotation when qty > 1 (hotel billing standard)
          if (qty > 1) {
            var rateStr = '     @Rs.' + item.price.toFixed(2) + ' each';
            lines.push(rateStr.substring(0, W));
          }
        } else {
          // No-price mode: wrap the name too
          var nameWordsFree = wrapText(name, W - 5);
          lines.push(qty + 'x  ' + nameWordsFree[0]);
          for (var wj = 1; wj < nameWordsFree.length; wj++) {
            lines.push('     ' + nameWordsFree[wj]);
          }
        }

        // Modifier lines indented under parent
        mods.forEach(function (m) {
          if (!m || !m.name) return;
          var modLabel = '     + ' + (m.name || '');
          if (hasPrices && parseFloat(m.price) > 0) {
            var modAmt = 'Rs.' + parseFloat(m.price).toFixed(2);
            lines.push(lr(trunc(modLabel, W - AMT_W - 1), rAlign(modAmt, AMT_W)));
          } else {
            lines.push(modLabel.substring(0, W));
          }
        });

        return lines.join('\n');
      }).join('\n');

      itemTableLines.push(itemBodyLines);

      // ── SECTION E: CHARGES SUMMARY ─────────────────────────────────────────
      var chargesLines = [sectionHeader('Charges')];

      chargesLines.push(lr('  Sub-Total', rAlign('Rs.' + baseSubtotal.toFixed(2), AMT_W + 4)));

      // [CHARGES FIX] — per-charge breakdown lines
      if (chargesList.length > 0) {
        chargesList.forEach(function (c) {
          var chLabel = '  ' + (c.label || c.name || 'Charge');
          var chAmt;
          if (c.chargeType === 'percent') {
            chAmt = Math.round(baseSubtotal * Math.min(c.value, 100) / 100 * 100) / 100;
            chLabel += ' (' + c.value + '%)';
          } else {
            chAmt = c.amount || 0;
          }
          chargesLines.push(lr(chLabel, rAlign('+Rs.' + chAmt.toFixed(2), AMT_W + 4)));
        });
      } else if (chargesTotal > 0) {
        // Fallback: no breakdown available, show total as one line
        chargesLines.push(lr('  Charges', rAlign('+Rs.' + chargesTotal.toFixed(2), AMT_W + 4)));
      }

      if (modifierTotal > 0) {
        chargesLines.push(lr('  Add-ons', rAlign('Rs.' + modifierTotal.toFixed(2), AMT_W + 4)));
      }

      if (discountAmt > 0) {
        chargesLines.push(lr('  Discount', rAlign('-Rs.' + discountAmt.toFixed(2), AMT_W + 4)));
      }

      if (showGST && gstRate > 0 && gstAmt > 0) {
        var halfGST  = gstRate / 2;
        var halfAmt  = (gstAmt / 2).toFixed(2);
        chargesLines.push(lr(
          '  CGST @ ' + halfGST.toFixed(1) + '%',
          rAlign('Rs.' + halfAmt, AMT_W + 4)
        ));
        chargesLines.push(lr(
          '  SGST @ ' + halfGST.toFixed(1) + '%',
          rAlign('Rs.' + halfAmt, AMT_W + 4)
        ));
      }

      if (roundDiff && roundDiff !== 0) {
        var roundSign = roundDiff >= 0 ? '+' : '-';
        chargesLines.push(lr(
          '  Round Off',
          rAlign(roundSign + 'Rs.' + Math.abs(roundDiff).toFixed(2), AMT_W + 4)
        ));
      }

      // ── SECTION F: GRAND TOTAL ─────────────────────────────────────────────
      var grandTotalLines = [
        heavy,
        lr('  GRAND TOTAL', rAlign('Rs.' + grandTotal.toFixed(2), AMT_W + 4)),
        heavy,
      ];

      // ── SECTION G: SETTLEMENT DETAILS ─────────────────────────────────────
      var settlementLines = [
        sectionHeader('Settlement Details'),
        lv('Mode', (payment.method || 'Cash').toUpperCase()),
        light,
      ];

      // ── SECTION H: FOOTER ─────────────────────────────────────────────────
      var footerLines = [];
      if (showFooter) {
        footerLines.push('');
        footerLines.push(centre(footerMsg));
      }
      footerLines.push('');
      footerLines.push('');

      // ── ASSEMBLE COMPLETE INVOICE ──────────────────────────────────────────
      var sections = [].concat(
        letterheadLines,
        invoiceRefLines,
        hasGuestSection ? guestLines : [],
        itemTableLines,
        chargesLines,
        grandTotalLines,
        settlementLines,
        footerLines
      );

      return sections
        .filter(function (l) { return l !== null && l !== undefined; })
        .join('\n');
    },

  };

  // ── Register with TemplateRegistry ────────────────────────────────────────
  global._TF_TEMPLATE_hotel = HotelTemplate;

  if (global.TemplateRegistry && typeof global.TemplateRegistry.register === 'function') {
    global.TemplateRegistry.register(HotelTemplate);
  }

  console.log('[HotelTemplate] ✅ Phase 24 loaded — id: hotel');

}(window));

/* ── template-renderer.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/template-renderer.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  The bridge between raw bill/order data and the final formatted receipt.
//  Accepts structured billData, resolves a template and a width profile,
//  delegates rendering to the template, and returns the formatted string.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Accept billData + templateId + widthProfile and produce a receipt string
//  ✅ Resolve templateId via TemplateRegistry (with classic fallback)
//  ✅ Resolve widthProfile via WidthProfiles (with w80 fallback)
//  ✅ Validate billData shape before passing to template render()
//  ✅ Never crash — all paths produce a string (may be error-informative)
//  ✅ Provide normalizeBillData() to convert raw order → canonical billData
//
//  DATA FLOW
//  ─────────────────────────────────────────────────────────────────────────
//
//  Raw order object (from counter.js / placeOrder / reprint path)
//       │
//       ▼
//  TemplateRenderer.normalizeBillData(order)
//       │  produces structured { identity, meta, totals, items, ... }
//       ▼
//  TemplateRenderer.render(billData, widthProfile, templateId)
//       │  resolves template + profile → delegates to template.render()
//       ▼
//  Formatted receipt string (plain text)
//
//  INTEGRATION PLAN (Phase 20+)
//  ─────────────────────────────────────────────────────────────────────────
//  Phase 20: generateBill() in print-helpers.js will call:
//    var billData = TemplateRenderer.normalizeBillData(order);
//    var text     = TemplateRenderer.render(billData, widthProfile, templateId);
//  Until then: existing generateThermalBill() is UNTOUCHED.
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ generateThermalBill() / generateBill() — untouched
//  ✘ printBill() / printKOT() — untouched
//  ✘ PrinterEngine / PrintService — untouched
//  ✘ BillingConfigManager storage keys — untouched
//  ✘ Any localStorage — untouched
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.TemplateRenderer && global.TemplateRenderer._phase === '19') {
    console.log('[TemplateRenderer] Already loaded (Phase 19) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  CANONICAL billData SHAPE
  //  This is the contract every template's render() receives.
  //
  //  {
  //    identity: {
  //      restaurantName: string,
  //      address:        string,
  //      phone:          string,
  //      gstNumber:      string,
  //      fssaiNumber:    string,
  //      footerMsg:      string,
  //    },
  //    meta: {
  //      date:     string,        // "DD/MM/YYYY"
  //      time:     string,        // "HH:MM AM/PM"
  //      table:    string,
  //      orderId:  string,
  //      custName: string,
  //    },
  //    sequence: {
  //      invoiceNum:  string,     // Formatted invoice number
  //      printLabel:  string,     // "PRINT #1" | "REPRINT #2" | ""
  //    },
  //    visibility: {
  //      showGST:    boolean,
  //      showPhone:  boolean,
  //      showFssai:  boolean,
  //      showFooter: boolean,
  //    },
  //    totals: {
  //      baseSubtotal:  number,
  //      modifierTotal: number,
  //      gstAmt:        number,
  //      grandTotal:    number,
  //      roundDiff:     number,
  //      gstRate:       number,   // percent: 5, 12, 18
  //      hasPrices:     boolean,
  //    },
  //    items: [
  //      {
  //        name:      string,
  //        qty:       number,
  //        price:     number,     // per-unit price
  //        modifiers: [{ name, price }]
  //      }
  //    ],
  //    payment: {
  //      method: string,          // "Cash" | "Card" | "UPI" | ...
  //    },
  //    _raw: object,              // Original order object (reference, not copied)
  //    _normalizedAt: number,     // Date.now() at normalization time
  //  }
  // ══════════════════════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  function _pad(n) { return String(n).padStart(2, '0'); }

  function _formatDate(d) {
    return _pad(d.getDate()) + '/' + _pad(d.getMonth() + 1) + '/' + d.getFullYear();
  }

  function _formatTime(d) {
    var h12  = d.getHours() % 12 || 12;
    var ampm = d.getHours() < 12 ? 'AM' : 'PM';
    return _pad(h12) + ':' + _pad(d.getMinutes()) + ' ' + ampm;
  }

  // ── BCM helper (non-crashing) ─────────────────────────────────────────────
  function _bcmGet(key, fallback) {
    try {
      if (global.BillingConfigManager) {
        var ps  = global.BillingConfigManager.getPrintSettings  ? global.BillingConfigManager.getPrintSettings()  : {};
        var cfg = global.BillingConfigManager.get               ? global.BillingConfigManager.get()               : {};
        return ps[key] || cfg[key] || fallback;
      }
    } catch (_) {}
    return fallback;
  }

  // ── WidthProfiles resolver (non-crashing) ─────────────────────────────────
  function _resolveWidthProfile(profileIdOrObject) {
    // Already a profile object
    if (profileIdOrObject && typeof profileIdOrObject === 'object' && profileIdOrObject.charWidth) {
      return profileIdOrObject;
    }

    // String id → look up via WidthProfiles
    if (typeof profileIdOrObject === 'string' && global.WidthProfiles) {
      try {
        var p = global.WidthProfiles.getById(profileIdOrObject);
        if (p) return p;
      } catch (_) {}
    }

    // Fallback: WidthProfiles default
    if (global.WidthProfiles) {
      try {
        var def = global.WidthProfiles.getDefault();
        if (def) return def;
      } catch (_) {}
    }

    // Hard fallback: synthetic 80mm profile
    return { id: 'w80', charWidth: 40 };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  normalizeBillData(order)
  //
  //  Converts a raw order object (as produced by placeOrder / currentOrder /
  //  reprint callers) into the canonical billData shape above.
  //
  //  Mirrors the field-extraction logic in generateThermalBill() exactly —
  //  same fallback chains, same field priorities.
  //  Does NOT mutate the original order.
  //
  //  @param {object} order  — raw order object
  //  @returns {object}      — canonical billData
  // ══════════════════════════════════════════════════════════════════════════
  function normalizeBillData(order) {
    if (!order || typeof order !== 'object') {
      console.error('[TemplateRenderer] normalizeBillData() — invalid order:', order);
      order = {};
    }

    var now = new Date();

    // ── Read BCM settings ────────────────────────────────────────────────────
    var bcmPs  = {};
    var bcmCfg = {};
    try {
      if (global.BillingConfigManager) {
        bcmPs  = global.BillingConfigManager.getPrintSettings ? global.BillingConfigManager.getPrintSettings() : {};
        bcmCfg = global.BillingConfigManager.get             ? global.BillingConfigManager.get()               : {};
      }
    } catch (_) {}

    // ── Identity ─────────────────────────────────────────────────────────────
    var identity = {
      restaurantName: bcmPs.restaurantName || bcmCfg.restaurantName || 'RESTAURANT',
      address:        bcmPs.address        || bcmCfg.location       || '',
      phone:          bcmPs.phone          || bcmCfg.phone          || '',
      gstNumber:      bcmPs.gstNumber      || bcmCfg.gstNumber      || '',
      fssaiNumber:    bcmPs.fssai          || bcmCfg.fssai          || '',
      footerMsg:      bcmPs.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F',
    };

    // ── Visibility ────────────────────────────────────────────────────────────
    var visibility = {
      showGST:    bcmPs.showGST    !== undefined ? !!bcmPs.showGST    : true,
      showPhone:  bcmPs.showPhone  !== undefined ? !!bcmPs.showPhone  : true,
      showFssai:  bcmPs.showFssai  !== undefined ? !!bcmPs.showFssai  : false,
      showFooter: bcmPs.showFooter !== undefined ? !!bcmPs.showFooter : true,
    };

    // ── Items ─────────────────────────────────────────────────────────────────
    var rawItems = Array.isArray(order.items) && order.items.length
      ? order.items
      : Array.isArray(order.orderItems) && order.orderItems.length
        ? order.orderItems.map(function (i) {
            return {
              name:  i.name || i.item_name || '',
              qty:   parseInt(i.qty || i.quantity || 1),
              price: parseFloat(i.price || 0),
            };
          })
        : [];

    var items = rawItems.map(function (item) {
      return {
        name:      (item.name || item.item_name || '').trim(),
        qty:       item.qty || item.quantity || 1,
        price:     parseFloat(item.price || 0),
        modifiers: Array.isArray(item.modifiers)
          ? item.modifiers.map(function (m) {
              return { name: m.name || '', price: parseFloat(m.price || 0) };
            })
          : [],
      };
    });

    var hasPrices = items.some(function (i) { return (i.price || 0) > 0; });

    // ── GST and totals ─────────────────────────────────────────────────────
    var gstRate      = parseFloat(bcmPs.gstRate || bcmCfg.gstPercent || 0) || 0;
    var taxInclusive = bcmPs.taxInclusive === true || bcmCfg.taxMode === 'inclusive';
    var totalRaw     = parseFloat(order.total || order._precomputedTotal || 0);

    var baseSubtotal, modifierTotal, gstAmt, grandTotal, roundDiff;

    if (typeof order.baseSubtotal === 'number' && order.baseSubtotal >= 0
        && typeof order.grandTotal === 'number') {
      // Canonical snapshot path (preferred)
      baseSubtotal  = order.baseSubtotal;
      modifierTotal = typeof order.modifierTotal === 'number' ? order.modifierTotal : 0;
      gstAmt        = typeof order.taxTotal      === 'number' ? order.taxTotal      : 0;
      grandTotal    = order.grandTotal;
      roundDiff     = typeof order.roundOffDiff  === 'number' ? order.roundOffDiff  : 0;
    } else {
      // Legacy derivation path
      modifierTotal = 0;
      roundDiff     = 0;
      var subtotalRaw = hasPrices
        ? items.reduce(function (s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
        : totalRaw;

      if (taxInclusive && gstRate > 0) {
        gstAmt       = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
        baseSubtotal = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal   = subtotalRaw;
      } else {
        baseSubtotal = subtotalRaw;
        gstAmt       = parseFloat(((baseSubtotal * gstRate) / 100).toFixed(2));
        grandTotal   = parseFloat((baseSubtotal + gstAmt).toFixed(2));
      }
    }

    // Round-off via BCM if not already pre-computed
    if (!roundDiff && global.BillingConfigManager && typeof global.BillingConfigManager.applyRoundOff === 'function') {
      try {
        var rounded = global.BillingConfigManager.applyRoundOff(grandTotal);
        roundDiff   = parseFloat((rounded - grandTotal).toFixed(2));
        grandTotal  = rounded;
      } catch (_) {}
    }

    // ── Invoice sequence ───────────────────────────────────────────────────
    var orderId    = order.orderId || order['order id'] || '-';
    var invoiceNum = '';
    var printLabel = order.printLabel || '';

    if (order.invoiceNumber) {
      invoiceNum = order.invoiceNumber;
      if (!printLabel && global.InvoiceLifecycleManager) {
        try { printLabel = global.InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
      }
    } else if (orderId && orderId !== '-' && global.InvoiceLifecycleManager) {
      try {
        var _ilmInv = global.InvoiceLifecycleManager.getInvoiceNumber(orderId);
        if (_ilmInv) {
          invoiceNum = _ilmInv;
          if (!printLabel) printLabel = global.InvoiceLifecycleManager.getPrintLabel(_ilmInv);
        }
      } catch (_) {}
    }
    if (!invoiceNum) {
      var invoicePrefix = bcmPs.invoicePrefix || bcmCfg.invoicePrefix || '';
      var alreadyFormatted = invoicePrefix && orderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
      invoiceNum = (invoicePrefix && !alreadyFormatted) ? invoicePrefix + '-' + orderId : orderId;
    }

    // ── Assemble canonical billData ────────────────────────────────────────
    return {
      identity:   identity,
      meta: {
        date:     _formatDate(now),
        time:     _formatTime(now),
        table:    order.table || order['table number'] || '-',
        orderId:  orderId,
        custName: order.name || '',
      },
      sequence: {
        invoiceNum:  invoiceNum,
        printLabel:  printLabel,
      },
      visibility: visibility,
      totals: {
        baseSubtotal:  baseSubtotal  || 0,
        modifierTotal: modifierTotal || 0,
        gstAmt:        gstAmt        || 0,
        discountAmt:   typeof order.discountAmt === 'number' ? order.discountAmt : 0,  // [PERMANENT FIX]
        grandTotal:    grandTotal    || 0,
        roundDiff:     roundDiff     || 0,
        gstRate:       gstRate,
        hasPrices:     hasPrices,
        chargesTotal:  typeof order.chargesTotal === 'number' ? order.chargesTotal : 0,  // [CHARGES FIX]
        chargesList:   Array.isArray(order.chargesList) ? order.chargesList : [],         // [CHARGES FIX]
      },
      items:   items,
      payment: { method: order.payment || 'Cash' },
      _raw:           order,
      _normalizedAt:  Date.now(),
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  render(billData, widthProfileOrId, templateId)
  //
  //  Core rendering function. Resolves template + profile, delegates render.
  //
  //  @param {object}        billData          — canonical billData (from normalizeBillData)
  //  @param {object|string} widthProfileOrId  — WidthProfiles profile object OR profile id string
  //  @param {string}        [templateId]      — template id; defaults to 'classic'
  //  @returns {string}                        — formatted receipt text
  // ══════════════════════════════════════════════════════════════════════════
  function render(billData, widthProfileOrId, templateId) {

    // ── Resolve width profile ────────────────────────────────────────────────
    var widthProfile = _resolveWidthProfile(widthProfileOrId);

    // ── Resolve template ─────────────────────────────────────────────────────
    var template = null;
    if (global.TemplateRegistry) {
      template = global.TemplateRegistry.get(templateId);
    } else {
      // TemplateRegistry not yet loaded — try global template cache
      var fallbackId = templateId || 'classic';
      template = global['_TF_TEMPLATE_' + fallbackId] || global._TF_TEMPLATE_classic || null;
      if (!template) {
        console.error('[TemplateRenderer] render() — TemplateRegistry not loaded and no fallback template found.');
        return _errorReceipt(billData, widthProfile, 'Template system not initialized.');
      }
    }

    if (!template) {
      console.error('[TemplateRenderer] render() — no template resolved for id:', templateId);
      return _errorReceipt(billData, widthProfile, 'Template "' + (templateId || 'classic') + '" not found.');
    }

    // ── Validate billData minimally ──────────────────────────────────────────
    if (!billData || typeof billData !== 'object') {
      console.error('[TemplateRenderer] render() — invalid billData:', billData);
      return _errorReceipt(null, widthProfile, 'Invalid bill data.');
    }

    // ── Delegate to template ─────────────────────────────────────────────────
    var result = '';
    try {
      result = template.render(billData, widthProfile);
    } catch (err) {
      console.error('[TemplateRenderer] render() — template.render() threw:', err, '| template:', template.id);
      return _errorReceipt(billData, widthProfile, 'Template render error: ' + (err.message || String(err)));
    }

    if (typeof result !== 'string') {
      console.error('[TemplateRenderer] render() — template did not return a string:', typeof result);
      return _errorReceipt(billData, widthProfile, 'Template returned non-string output.');
    }

    console.log(
      '[TemplateRenderer] render() complete:',
      'template:', template.id,
      '| width:', widthProfile.id || widthProfile.charWidth,
      '| chars:', result.length
    );

    return result;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  renderFromOrder(order, widthProfileOrId, templateId)
  //
  //  Convenience method: normalizes a raw order then renders it.
  //  Equivalent to:
  //    render(normalizeBillData(order), widthProfile, templateId)
  //
  //  @param {object}        order             — raw order object
  //  @param {object|string} widthProfileOrId  — profile or profile id
  //  @param {string}        [templateId]      — template id; defaults to 'classic'
  //  @returns {string}
  // ══════════════════════════════════════════════════════════════════════════
  function renderFromOrder(order, widthProfileOrId, templateId) {
    var billData = normalizeBillData(order);
    return render(billData, widthProfileOrId, templateId);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL: error receipt
  //  Produces a minimal safe receipt string when something goes wrong.
  //  Never throws — always returns a string.
  // ══════════════════════════════════════════════════════════════════════════
  function _errorReceipt(billData, widthProfile, reason) {
    var W = (widthProfile && widthProfile.charWidth) ? widthProfile.charWidth : 40;
    var lines = [
      '='.repeat(W),
      ' PRINT ERROR',
      '-'.repeat(W),
      reason || 'Unknown error',
      '-'.repeat(W),
      ' Please contact support.',
      '='.repeat(W),
    ];
    // Append order id if available
    if (billData && billData.meta && billData.meta.orderId) {
      lines.splice(3, 0, ' Order: ' + billData.meta.orderId);
    }
    return lines.join('\n');
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    var registryStatus = global.TemplateRegistry ? global.TemplateRegistry.status() : null;
    return {
      phase:          '19',
      module:         'template-renderer',
      registryLoaded: !!global.TemplateRegistry,
      widthProfilesLoaded: !!global.WidthProfiles,
      bcmLoaded:      !!global.BillingConfigManager,
      registry:       registryStatus,
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.TemplateRenderer = {
    _phase:  '19',
    _module: 'template-renderer',

    normalizeBillData,
    render,
    renderFromOrder,
    status,
  };

  console.log('[TemplateRenderer] ✅ Phase 19 loaded — render() + normalizeBillData() active.');

}(window));

/* ── print-helpers.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/print-helpers.js — TableFlow Shared Print Utility
//  Regression fix for Phase 7A extraction.
//
//  Provides:
//    generateKOTText(order)          — plain-text KOT for thermal printer
//    generateKOT(order)              — alias (legacy compat)
//    printKOT(order, _btn)           — send KOT to Print Agent
//    sendToPrinterKOT(content)       — auto-print path (placeOrder)
//    sendKOTToPrint(order)           — direct KOT send (legacy alias)
//    generateBill(orderData, _btn)   — async: build bill + send to agent
//    generateThermalBill(order)      — standalone plain-text bill builder
//    printBill(content, btn, logoUrl)— send pre-built bill to Print Agent
//
//  Both counter.html and dashboard.html load this file BEFORE their
//  page-level script.  All functions are assigned to window so they are
//  accessible globally.
//
//  Depends on:
//    window.PRINT_ENABLED   — set by loadSettings() in each page script
//    window.BILL_PRINTER    — optional: target printer name
//    window.KITCHEN_PRINTER — optional: target printer name
//    window.BACKEND_URL     — set by page script
//    getAuthToken()         — from shared/auth.js
//    showToast()            — defined in each page script (with fallback)
//    eventBus               — from shared/eventbus.js (optional)
//
//  Design rules:
//    • Zero UI rendering — print infrastructure only
//    • Never calls placeOrder, loadOrders, renderAll, or any page function
//    • All existing function signatures are preserved exactly
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Internal helpers ──────────────────────────────────────────────────────

  function _toast(msg, type) {
    if (typeof notify !== 'undefined') {
      var t = type === 'success' ? 'success' : type === 'error' ? 'error' : 'warning';
      notify[t](msg);
    }
    if (typeof showToast === 'function') { showToast(msg, type || 'error'); return; }
    var el = document.getElementById('toast');
    if (el) { el.textContent = msg; el.className = 'toast ' + (type || 'error') + ' show'; setTimeout(function(){ el.className = 'toast'; }, 3500); }
  }

  function _getPrintEnabled() {
    return (typeof PRINT_ENABLED !== 'undefined') ? PRINT_ENABLED : false;
  }

  function _getBillPrinter() {
    // ── THERMAL PRINTER FIX (Phase 26A.4) ──────────────────────────────────
    // Check both the local closure variable (set by counter.js loadSettings)
    // AND window.BILL_PRINTER (set by _hydratePrinterConfig and PrinterConfig.loadFromAPI).
    // The local variable may be empty if this function is called before loadSettings()
    // completes; window.BILL_PRINTER is the authoritative fallback.
    var _local  = (typeof BILL_PRINTER    !== 'undefined') ? BILL_PRINTER    : '';
    var _global = (typeof window !== 'undefined' && window.BILL_PRINTER) ? window.BILL_PRINTER : '';
    return (_local || _global) || undefined;
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
  }

  function _getKitchenPrinter() {
    // ── THERMAL PRINTER FIX (Phase 26A.4) ──────────────────────────────────
    var _local  = (typeof KITCHEN_PRINTER !== 'undefined') ? KITCHEN_PRINTER : '';
    var _global = (typeof window !== 'undefined' && window.KITCHEN_PRINTER) ? window.KITCHEN_PRINTER : '';
    return (_local || _global) || undefined;
    // ── END THERMAL PRINTER FIX ─────────────────────────────────────────────
  }

  function _getBackendUrl() {
    if (typeof BACKEND_URL !== 'undefined' && BACKEND_URL) return BACKEND_URL;
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000' : window.location.origin;
  }

  // ─── KOT duplicate-print guards ────────────────────────────────────────────
  // Declared here so counter + dashboard share the same lock within a tab.
  // Cross-tab dedup is handled by BroadcastSync elsewhere.
  if (!global._kotPrintInProgress)  global._kotPrintInProgress  = false;
  if (!global._kotPrintedOrderIds)  global._kotPrintedOrderIds  = new Set();
  if (!global._printBillInProgress) global._printBillInProgress = false;

  // ═══════════════════════════════════════════════════════════════════
  //  generateKOTText(order) — thermal KOT, plain-text, width-profile-driven
  //  Phase 17: W derived from PrinterConfig.getKOTWidthProfile() →
  //            WidthProfiles.getById() → profile.charWidth.
  //            Fallback chain: WidthProfiles.getDefault() → 32.
  // ═══════════════════════════════════════════════════════════════════
  function generateKOTText(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateKOTText] Invalid order:', order);
      return '';
    }

    // ── Phase 17: Derive W from WidthProfiles registry (KOT role) ────────────
    // Lookup chain:
    //   PrinterConfig.getKOTWidthProfile()   — resolved profile id ('w58', 'w80', …)
    //   → WidthProfiles.getById(profileId)   — full profile object
    //   → profile.charWidth                  — characters per line
    //   → WidthProfiles.getDefault()         — if getById() returned null
    //   → 32                                 — literal last-resort (58mm KOT default)
    //
    // 32 is the literal last-resort (not 40) because KOT printers are
    // predominantly 58mm in Indian F&B POS deployments (charWidth=32),
    // whereas bill printers default to 80mm (charWidth=42/40).
    // This matches the pre-Phase-17 hardcoded value so zero regression occurs
    // when neither PrinterConfig nor WidthProfiles is available.
    var _p17KotProfileId = (typeof PrinterConfig !== 'undefined' &&
                            typeof PrinterConfig.getKOTWidthProfile === 'function')
      ? PrinterConfig.getKOTWidthProfile()
      : null;
    var _p17KotProfile = null;
    if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
      if (_p17KotProfileId) {
        _p17KotProfile = WidthProfiles.getById(_p17KotProfileId) || WidthProfiles.getDefault() || null;
      } else {
        _p17KotProfile = WidthProfiles.getDefault() || null;
      }
    }
    var W = (_p17KotProfile && typeof _p17KotProfile.charWidth === 'number')
      ? _p17KotProfile.charWidth
      : 32;
    console.log('[generateKOTText] Phase 17 — kotWidthProfile:', _p17KotProfileId || '(none/fallback)',
      '| charWidth (W):', W,
      '| source:', _p17KotProfile ? _p17KotProfile.id : 'fallback-literal-32');
    console.log('[KOT WIDTH] profile:', _p17KotProfileId || 'w80-fallback');
    console.log('[KOT WIDTH] charWidth:', W);
    // ── End Phase 17 width resolution ─────────────────────────────────────────

    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);

    var orderId = order['order id'] || order['order_id'] || order.orderId || '-';
    var table   = order['table number'] || order.table || '-';
    var timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    var parsedItems = [];
    if (Array.isArray(order.orderItems) && order.orderItems.length) {
      parsedItems = order.orderItems.map(function(i) {
        return {
          quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
          name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.items) && order.items.length) {
      parsedItems = order.items.map(function(i) {
        return {
          quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
          name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
          modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
        };
      }).filter(function(i) { return i.name; });
    } else if (Array.isArray(order.food) && order.food.length) {
      // KOTRuntime (Phase 7G.3): food is an array of enriched item objects
      parsedItems = order.food.map(function(i) {
        if (typeof i === 'object' && i !== null) {
          return {
            quantity:  parseInt(i.qty || i.quantity || 1, 10) || 1,
            name:      (i.name || i.item_name || '').trim() + (i.size ? ' (' + i.size + ')' : ''),
            modifiers: Array.isArray(i.modifiers) ? i.modifiers : [],
          };
        }
        var s = String(i).trim();
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim(), modifiers: [] };
        return { quantity: 1, name: s, modifiers: [] };
      }).filter(function(i) { return i.name; });
    } else {
      // Legacy: food as comma-separated string e.g. '1x Paneer Tikka, 2x Chai'
      var rawFood = typeof order.food === 'string' ? order.food : '';
      parsedItems = rawFood.split(',').map(function(s) { return s.trim(); }).filter(Boolean).map(function(s) {
        var m = s.match(/^(\d+)[xX]\s*(.+)$/);
        if (m) return { quantity: m[1], name: m[2].trim(), modifiers: [] };
        return { quantity: 1, name: s, modifiers: [] };
      });
    }

    // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item in KOT
    var itemLines = parsedItems.map(function(item) {
      var parentLine = item.quantity + 'x ' + item.name;
      var mods = Array.isArray(item.modifiers) ? item.modifiers : [];
      if (mods.length === 0) return parentLine;
      var modLines = mods.map(function(m) {
        return '   + ' + (m.name || '');
      });
      return [parentLine].concat(modLines).join('\n');
    }).join('\n');

    return [
      '',
      border,
      '      KITCHEN ORDER TICKET',
      '              KOT',
      border,
      'Order : ' + orderId,
      'Table : ' + table,
      'Time  : ' + timeStr,
      dashes,
      'ITEMS:',
      dashes,
      itemLines,
      dashes,
      '',
      '',
    ].join('\n');
  }

  // Alias for legacy compatibility
  function generateKOT(order) {
    return generateKOTText(order);
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printKOT(order, _btn) — manual KOT button handler
  // ═══════════════════════════════════════════════════════════════════
  function printKOT(order, _btn) {
    console.log('[printKOT] Called. PRINT_ENABLED =', _getPrintEnabled());

    if (!order || typeof order !== 'object') {
      console.error('[printKOT] Invalid order:', order);
      _toast('Order data invalid — cannot print KOT', 'error');
      return;
    }

    if (!_getPrintEnabled()) {
      console.log('🚫 [printKOT] Print blocked — PRINT_ENABLED is OFF.');
      return;
    }

    var orderId = order['order id'] || order['order_id'] || '';

    // Session-level dedup
    if (orderId && global._kotPrintedOrderIds.has(orderId)) {
      console.warn('⚠️ [printKOT] Order', orderId, 'already KOT-printed this session — blocked.');
      if (_btn) {
        var orig = _btn.textContent;
        _btn.textContent = '✅ Already Printed';
        setTimeout(function() { _btn.textContent = orig; }, 2000);
      }
      return;
    }

    // In-flight lock
    if (global._kotPrintInProgress) {
      console.warn('⚠️ [printKOT] Another KOT print in progress — ignoring.');
      return;
    }
    global._kotPrintInProgress = true;

    if (_btn) { _btn.disabled = true; _btn.textContent = '⏳ Printing…'; }

    var content = generateKOTText(order);
    console.log('KOT CONTENT:\n' + content);

    if (!content || content.trim() === '') {
      console.error('❌ [printKOT] KOT content empty — aborting.');
      _toast('⚠ KOT content empty — no items in order', 'error');
      global._kotPrintInProgress = false;
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      return;
    }

    if (orderId) global._kotPrintedOrderIds.add(orderId);

    // [Phase 7] Route through PrintService — transport selected by USE_NATIVE_PRINTING flag.
    // LEGACY_AGENT (default): identical to direct fetch. NATIVE_ELECTRON: via window.printerAPI.
    var _kotPrintService = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_kotPrintService) {
      _kotPrintService.printKOT({ content: content, orderId: orderId })
        .then(function(result) {
          if (result && result.success) {
            console.log('✅ [printKOT] KOT sent for order', orderId);
            if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_SUCCESS', { job: 'KOT', orderId: orderId });
            if (_btn) {
              _btn.textContent = '✅ KOT Sent!';
              setTimeout(function() { if (_btn && !_btn.disabled) _btn.textContent = '🍳 KOT'; }, 4000);
            }
          } else {
            var _kotErr = result && result.error ? result.error : 'Print failed';
            console.error('❌ [printKOT] Print error:', _kotErr);
            if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + _kotErr, orderId: orderId });
            if (orderId) global._kotPrintedOrderIds.delete(orderId);
            if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
          }
        })
        .catch(function(err) {
          console.error('❌ [printKOT] PrintService error:', err);
          if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'KOT print failed — ' + err.message, orderId: orderId });
          if (orderId) global._kotPrintedOrderIds.delete(orderId);
          if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
        })
        .finally(function() {
          global._kotPrintInProgress = false;
        });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed.
      // PrintService is required. If this branch executes, print-service.js
      // was not loaded before print-helpers.js — check load order in counter.html / dashboard.html.
      console.error('❌ [printKOT] PrintService unavailable — KOT not sent for order', orderId);
      if (typeof eventBus !== 'undefined') eventBus.emit('PRINTER_ERROR', { message: 'PrintService not loaded', orderId: orderId });
      if (_btn) { _btn.disabled = false; _btn.textContent = '🍳 KOT'; }
      global._kotPrintInProgress = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  sendToPrinterKOT(content) — auto-print on placeOrder
  // ═══════════════════════════════════════════════════════════════════
  function sendToPrinterKOT(content) {
    if (global._kotPrintInProgress) {
      console.warn('⚠️ [sendToPrinterKOT] KOT print in progress — ignoring.');
      return;
    }
    global._kotPrintInProgress = true;

    var plainContent;
    try {
      var order = typeof content === 'string' ? JSON.parse(content) : content;
      plainContent = generateKOTText(order);
    } catch (e) {
      if (typeof content === 'string' && !content.trim().startsWith('<') && !content.trim().startsWith('{')) {
        plainContent = content;
      } else {
        console.error('[sendToPrinterKOT] Could not parse order:', e);
        global._kotPrintInProgress = false;
        return;
      }
    }

    if (!plainContent || plainContent.trim() === '') {
      console.error('[sendToPrinterKOT] KOT content empty — aborting.');
      global._kotPrintInProgress = false;
      return;
    }

    // [Phase 7] Route through PrintService
    var _stkPs = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_stkPs) {
      _stkPs.printKOT({ content: plainContent })
        .then(function(result) {
          if (result && result.success) { console.log('✅ KOT sent to printer'); }
          else { console.error('❌ KOT Print error', result && result.error); }
        })
        .catch(function(err) { console.error('❌ KOT Print error', err); })
        .finally(function() {
          setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
        });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      console.error('❌ [sendToPrinterKOT] PrintService unavailable — KOT not sent.');
      setTimeout(function() { global._kotPrintInProgress = false; }, 2000);
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  sendKOTToPrint(order) — direct KOT send (legacy alias)
  // ═══════════════════════════════════════════════════════════════════
  function sendKOTToPrint(order) {
    var content = generateKOTText(order);
    // [Phase 7] Route through PrintService
    if (typeof PrintService !== 'undefined') {
      PrintService.printKOT({ content: content })
        .then(function(r) {
          if (r && r.success) { console.log('KOT sent to printer'); }
          else { console.error('Print error', r && r.error); }
        })
        .catch(function(err) { console.error('Print error', err); });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      console.error('❌ [sendKOTToPrint] PrintService unavailable — KOT not sent.');
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateThermalBill(order) — standalone plain-text bill, 40-char
  //  Phase 7B.BILLING.7: reads BillingConfigManager when available.
  //  Falls back to order-level defaults for Electron-offline safety.
  // ═══════════════════════════════════════════════════════════════════
  function generateThermalBill(order) {
    if (!order || typeof order !== 'object') {
      console.error('[generateThermalBill] Invalid order:', order);
      return '';
    }

    // ── Pull live config from BillingConfigManager (Phase 7B.BILLING.7) ──
    var _bcmPs = {};
    var _bcmCfg = {};
    if (typeof BillingConfigManager !== 'undefined') {
      try { _bcmPs  = BillingConfigManager.getPrintSettings() || {}; } catch (_) {}
      try { _bcmCfg = BillingConfigManager.get() || {}; } catch (_) {}
      console.log('[THERMAL PRINT] generateThermalBill() — BCM loaded, restaurantName:', _bcmPs.restaurantName);
    } else {
      console.warn('[THERMAL PRINT] generateThermalBill() — BillingConfigManager not available, using fallback values');
    }

    // ── Phase 16: Derive W from WidthProfiles registry (bill role) ────────────
    // Lookup chain: PrinterConfig.getBillWidthProfile() → WidthProfiles.getById()
    //   → profile.charWidth → WidthProfiles.getDefault() → literal 40 (last resort).
    // Literal 40 is only reached when both globals are absent — zero regression.
    var _p16BillProfileId = (typeof PrinterConfig !== 'undefined' &&
                             typeof PrinterConfig.getBillWidthProfile === 'function')
      ? PrinterConfig.getBillWidthProfile()
      : 'w80';
    var _p16BillProfile = null;
    if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
      _p16BillProfile = WidthProfiles.getById(_p16BillProfileId) ||
                        WidthProfiles.getDefault() ||
                        null;
    }
    var W = (_p16BillProfile && typeof _p16BillProfile.charWidth === 'number')
      ? _p16BillProfile.charWidth
      : 40;
    console.log('[generateThermalBill] Phase 16 — billWidthProfile:', _p16BillProfileId,
      '| charWidth (W):', W,
      '| source:', _p16BillProfile ? _p16BillProfile.id : 'fallback-literal');
    console.log('[BILL WIDTH] profile:', _p16BillProfileId || 'w80-fallback');
    console.log('[BILL WIDTH] charWidth:', W);
    // ── End Phase 16 width resolution ─────────────────────────────────────────

    var border = '='.repeat(W);
    var dashes = '-'.repeat(W);
    var thin   = '.'.repeat(W);

    var centre = function(str) {
      str = String(str || '');
      if (str.length >= W) return str.substring(0, W);
      var spaces = Math.floor((W - str.length) / 2);
      return ' '.repeat(spaces) + str;
    };

    var lr = function(left, right) {
      left  = String(left  || '');
      right = String(right || '');
      var total = left.length + right.length;
      if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
      return left + ' '.repeat(W - total) + right;
    };

    var now  = new Date();
    var pad  = function(n) { return String(n).padStart(2, '0'); };
    var date = pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
    var h12  = now.getHours() % 12 || 12;
    var ampm = now.getHours() < 12 ? 'AM' : 'PM';
    var time = pad(h12) + ':' + pad(now.getMinutes()) + ' ' + ampm;

    // ── Identity from BCM ──────────────────────────────────────────────────
    var restaurantName = _bcmPs.restaurantName || _bcmCfg.restaurantName || 'RESTAURANT';
    var address        = _bcmPs.address        || _bcmCfg.location       || '';
    var phone          = _bcmPs.phone          || _bcmCfg.phone          || '';
    var gstNumber      = _bcmPs.gstNumber      || _bcmCfg.gstNumber      || '';
    var fssaiNumber    = _bcmPs.fssai          || _bcmCfg.fssai          || '';
    var footerMsg      = _bcmPs.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F';
    var invoicePrefix  = _bcmPs.invoicePrefix  || _bcmCfg.invoicePrefix  || '';

    // ── Visibility flags ───────────────────────────────────────────────────
    var showGST    = _bcmPs.showGST    !== undefined ? !!_bcmPs.showGST    : true;
    var showPhone  = _bcmPs.showPhone  !== undefined ? !!_bcmPs.showPhone  : true;
    var showFssai  = _bcmPs.showFssai  !== undefined ? !!_bcmPs.showFssai  : false;
    var showFooter = _bcmPs.showFooter !== undefined ? !!_bcmPs.showFooter : true;

    // ── GST calculation (Phase 7B.BILLING.7) ──────────────────────────────
    var gstRate     = parseFloat(_bcmPs.gstRate || _bcmCfg.gstPercent || 0) || 0;
    var taxInclusive = _bcmPs.taxInclusive === true || _bcmCfg.taxMode === 'inclusive';

    var orderId  = order.orderId || order['order id'] || '-';
    var table    = order.table || order['table number'] || '-';
    var payment  = order.payment || 'Cash';
    var custName = order.name || '';
    var totalRaw = parseFloat(order.total || order._precomputedTotal || 0);

    var items = Array.isArray(order.items) && order.items.length ? order.items
      : Array.isArray(order.orderItems) && order.orderItems.length
        ? order.orderItems.map(function(i) { return { name: i.name || i.item_name || '', qty: parseInt(i.qty || i.quantity || 1), price: parseFloat(i.price || 0) }; })
        : [];

    var hasPrices = items.some(function(i) { return (i.price || 0) > 0; });

    // [PRINT USING CANONICAL SNAPSHOT] preferred path
    // Preferred: canonical fields from window.currentOrder (set by _renderSummary).
    // Fallback: derive from raw totals for legacy / reprint callers.
    var baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff;

    if (typeof order.baseSubtotal === 'number' && order.baseSubtotal >= 0
        && typeof order.grandTotal === 'number') {
      // [PRINT USING CANONICAL SNAPSHOT] — read directly from authoritative snapshot
      baseSubtotal     = order.baseSubtotal;
      modifierTotalAmt = typeof order.modifierTotal === 'number' ? order.modifierTotal : 0;
      gstAmt           = typeof order.taxTotal      === 'number' ? order.taxTotal      : 0;
      grandTotal       = order.grandTotal;
      roundDiff        = typeof order.roundOffDiff  === 'number' ? order.roundOffDiff  : 0;
      console.log('[PRINT USING CANONICAL SNAPSHOT] generateThermalBill() — reading authoritative snapshot.');
    } else {
      // Fallback: legacy callers without separated billing fields
      console.warn('[BILLING SNAPSHOT] generateThermalBill() — canonical fields missing, using fallback derivation.');
      modifierTotalAmt = 0;
      roundDiff        = 0;
      var subtotalRaw  = hasPrices
        ? items.reduce(function(s, i) { return s + ((i.price || 0) * (i.qty || 1)); }, 0)
        : totalRaw;

      if (taxInclusive && gstRate > 0) {
        gstAmt       = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
        baseSubtotal = parseFloat((subtotalRaw - gstAmt).toFixed(2));
        grandTotal   = subtotalRaw;
      } else {
        baseSubtotal = subtotalRaw;
        gstAmt       = parseFloat(((baseSubtotal * gstRate) / 100).toFixed(2));
        grandTotal   = parseFloat((baseSubtotal + gstAmt).toFixed(2));
      }
    }

    // Keep legacy var name for downstream compat
    var subtotal = baseSubtotal;

    console.log('[BASE SUBTOTAL]', baseSubtotal, '| [MODIFIER TOTAL]', modifierTotalAmt,
      '| [TAX TOTAL]', gstAmt, '| [ROUND OFF]', roundDiff, '| [GRAND TOTAL]', grandTotal);

    // Round-off via BCM if available (only when not already pre-computed from order context)
    if (!roundDiff && typeof BillingConfigManager !== 'undefined' && typeof BillingConfigManager.applyRoundOff === 'function') {
      var _rounded7M = BillingConfigManager.applyRoundOff(grandTotal);
      roundDiff  = parseFloat((_rounded7M - grandTotal).toFixed(2));
      grandTotal = _rounded7M;
    }

    var halfGST = gstRate / 2;

    // ── Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager ──
    //  Priority: ctx.invoiceNumber > ILM lookup > legacy prefix fallback
    var invoiceNum = '';
    var printLabel = order.printLabel || '';

    if (order.invoiceNumber) {
      invoiceNum = order.invoiceNumber;
      if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
        try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
      }
      console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from ctx:', invoiceNum, 'printLabel:', printLabel);
    } else if (orderId && orderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
      try {
        var _ilmInv = InvoiceLifecycleManager.getInvoiceNumber(orderId);
        if (_ilmInv) {
          invoiceNum = _ilmInv;
          if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmInv);
          console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from ILM:', invoiceNum, 'printLabel:', printLabel);
        }
      } catch (_) {}
    }
    // Legacy fallback
    // CRITICAL: if orderId already IS a formatted bill number (e.g. "BILL-2025-26-0001")
    // do NOT prepend invoicePrefix again — causes BILLBILL-... double prefix.
    if (!invoiceNum) {
      var _tbAlreadyFormatted = invoicePrefix && orderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
      invoiceNum = (invoicePrefix && !_tbAlreadyFormatted) ? invoicePrefix + '-' + orderId : orderId;
      console.log('[PRINT SEQUENCE] generateThermalBill() — invoiceNum from legacy fallback:', invoiceNum, '| alreadyFormatted:', _tbAlreadyFormatted);
    }

    // ── Item rows ──────────────────────────────────────────────────────────
    // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item
    var itemLines = items.map(function(item) {
      var name = (item.name || item.item_name || '').trim();
      var qty  = item.qty || item.quantity || 1;
      var mods = Array.isArray(item.modifiers) ? item.modifiers : [];

      var parentLine;
      if (hasPrices && item.price > 0) {
        parentLine = lr('  ' + qty + 'x ' + name, 'Rs.' + (item.price * qty).toFixed(0));
      } else {
        parentLine = '  ' + qty + 'x ' + name;
      }

      if (mods.length === 0) return parentLine;

      // Modifier child lines — indented under parent, never a separate order item
      var modLines = mods.map(function(m) {
        var modLabel = '    + ' + (m.name || '');
        if (hasPrices && parseFloat(m.price) > 0) {
          return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(0));
        }
        return modLabel;
      });

      return [parentLine].concat(modLines).join('\n');
    }).join('\n');

    // ── 7M.CART.INVOICE.PRICE.RENDER.FIX: Build receipt with full breakdown ──
    var gstLines = (showGST && gstRate > 0 && gstAmt > 0)
      ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
        lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
      : null;

    // Modifier total row — only shown when modifiers/addons present
    var modifierLine = (modifierTotalAmt > 0)
      ? lr('  Modifiers', 'Rs.' + modifierTotalAmt.toFixed(2))
      : null;

    // Round-off row — only shown when rounding was applied
    var roundOffLine = (roundDiff && roundDiff !== 0)
      ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
      : null;

    console.log('[GST PRINT] generateThermalBill() — gstRate:', gstRate, '%, taxInclusive:', taxInclusive, ', gstAmt:', gstAmt, ', grandTotal:', grandTotal);

    return [
      '',
      border,
      centre(restaurantName),
      address                       ? centre(address)                  : null,
      (showPhone && phone)          ? centre('Tel: ' + phone)          : null,
      (showGST && gstNumber)        ? centre('GSTIN: ' + gstNumber)    : null,
      (showFssai && fssaiNumber)    ? centre('FSSAI: ' + fssaiNumber)  : null,
      border,
      centre('** TAX INVOICE **'),
      dashes,
      lr('Invoice: ' + invoiceNum, 'Date: ' + date),
      lr('Time   : ' + time,       'Table: ' + table),
      // Phase 7H.3.A — Order ID line (always show when distinct from invoice number)
      (orderId && orderId !== '-' && orderId !== invoiceNum)
        ? lr('Order ID: ' + orderId, '')
        : null,
      // Phase 7H.3.A — Print / Reprint label
      // PRINT #1  → "Print  : PRINT #1"
      // REPRINT #N → dashes + centred "*** REPRINT #N ***" + dashes  (visually separated)
      (function() {
        if (!printLabel) return null;
        if (printLabel === 'PRINT #1') return centre('Print  : PRINT #1');
        // Build canonical REPRINT label from printLabel (handles both
        // "REPRINT #2" from ILM and legacy "PRINT #2" shape)
        var _rpLabel = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
        if (_rpLabel.indexOf('REPRINT') === -1) _rpLabel = 'REPRINT ' + printLabel;
        return dashes + '\n' + centre('*** ' + _rpLabel + ' ***') + '\n' + dashes;
      }()),
      custName ? lr('Name   : ' + custName, '') : null,
      dashes,
      hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
      thin,
      itemLines,
      dashes,
      lr('  Subtotal',  'Rs.' + baseSubtotal.toFixed(2)),
      modifierLine,
      gstLines,
      roundOffLine,
      border,
      lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
      border,
      lr('  Payment:', payment.toUpperCase()),
      '',
      showFooter ? centre(footerMsg) : null,
      '',
      '',
    ].filter(function(l) { return l !== null; }).join('\n');
  }

  // ═══════════════════════════════════════════════════════════════════
  //  printBill(content, btn, logoUrl) — send pre-built bill to agent
  //  Phase 7B.BILLING.7: emits print:started / print:completed / print:failed
  // ═══════════════════════════════════════════════════════════════════
  function printBill(billContent, _triggerBtn, logoUrl) {
    if (!billContent || billContent.trim() === '') {
      console.error('❌ [printBill] billContent is empty — aborting.');
      _toast('⚠ Bill content is empty — cannot print', 'error');
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('print:failed', { error: 'Bill content empty', ts: Date.now() });
      }
      return;
    }

    if (global._printBillInProgress) {
      console.warn('⚠️ [printBill] Print already in progress — ignoring duplicate request.');
      return;
    }
    global._printBillInProgress = true;

    // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:started
    var _printMeta = { contentLength: billContent.length, hasLogo: !!(logoUrl && logoUrl.length > 0), ts: Date.now() };
    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit('print:started', _printMeta); } catch (_) {}
    }
    console.log('[PRINT ENGINE] print:started emitted — contentLength:', _printMeta.contentLength, 'hasLogo:', _printMeta.hasLogo);

    if (_triggerBtn) { _triggerBtn.disabled = true; _triggerBtn.textContent = '⏳ Printing…'; }

    var _printerName = _getBillPrinter();

    // ── [PHASE 26A.2 TRACE — STAGE 1] ── REMOVE AFTER ANALYSIS ──────────
    console.log('[BILL PRINTER TRACE] STAGE 1 | print-helpers.js | printBill() | Configured BILL_PRINTER:', _printerName !== undefined ? JSON.stringify(_printerName) : '(undefined — window.BILL_PRINTER not set)');
    // ── END TRACE ─────────────────────────────────────────────────────────

    // [Phase 7] Route through PrintService — transport selected by USE_NATIVE_PRINTING flag.
    // Audit events (print:started, print:completed, print:failed) are emitted by PrintService
    // so they continue to reach PrintSequenceManager / ActivityLogger regardless of transport.
    var _pbPs = (typeof PrintService !== 'undefined') ? PrintService : null;
    if (_pbPs) {
      // Pass content + metadata; PrintService handles transport + audit events
      _pbPs.printBill({
        content:     billContent,
        logoUrl:     logoUrl     || undefined,
        printerName: _printerName || undefined,
      })
      .then(function(result) {
        if (result && result.success) {
          console.log('✅ [printBill] Bill sent successfully (transport: ' + result.transport + ').');
          if (_triggerBtn) {
            _triggerBtn.textContent = '✅ Printed!';
            setTimeout(function() {
              _triggerBtn.disabled    = false;
              _triggerBtn.textContent = '🧾 Bill';
            }, 3000);
          }
        } else {
          var _pbErr = result && result.error ? result.error : 'Print failed';
          console.error('❌ [printBill] PrintService error:', _pbErr);
          if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
        }
      })
      .catch(function(err) {
        console.error('❌ [printBill] PrintService threw:', err);
        if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      })
      .finally(function() {
        global._printBillInProgress = false;
      });
    } else {
      // Phase 10.5: Legacy Print Agent fallback removed. PrintService is required.
      // If this branch executes, print-service.js was not loaded before print-helpers.js.
      console.error('❌ [printBill] PrintService unavailable — Bill not sent.');
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:failed', { error: 'PrintService not loaded', ts: Date.now() }); } catch (_) {}
      }
      if (_triggerBtn) { _triggerBtn.disabled = false; _triggerBtn.textContent = '🧾 Bill'; }
      global._printBillInProgress = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateBillData(orderData, resolvedSettings, computedTotals)
  //  Phase 20B: Data-extraction helper.
  //
  //  Converts already-resolved settings + computed totals (from the
  //  generateBill() preamble) into the canonical billData shape
  //  expected by TemplateRenderer / Classic Template.
  //
  //  This function is PURE DATA — no formatting, no separators, no
  //  layout logic. All layout decisions belong to the template.
  //
  //  @param {object} orderData       — raw order object
  //  @param {object} settings        — resolved settings from BCM/backend:
  //    { restaurantName, address, phone, gstNumber, fssaiNumber,
  //      footerMsg, showGST, showPhone, showFssai, showFooter,
  //      gstRate, taxInclusive, invoicePrefix, datetimeFormat,
  //      showStaff }
  //  @param {object} totals          — pre-computed billing totals:
  //    { baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff }
  //  @param {object} sequenceInfo    — invoice sequence resolution:
  //    { invoiceNum, printLabel, staffName, formattedDate, formattedTime }
  //  @returns {object}               — canonical billData
  // ═══════════════════════════════════════════════════════════════════
  function generateBillData(orderData, settings, totals, sequenceInfo) {
    var items = (Array.isArray(orderData.items) ? orderData.items : []).map(function (item) {
      return {
        name:      (item.name || item.item_name || '').trim(),
        qty:       item.qty || item.quantity || 1,
        price:     parseFloat(item.price || 0),
        size:      item.size || '',
        modifiers: Array.isArray(item.modifiers)
          ? item.modifiers.map(function (m) {
              return { name: m.name || '', price: parseFloat(m.price || 0) };
            })
          : [],
      };
    });

    var hasPrices = items.some(function (i) { return (i.price || 0) > 0; });

    return {
      identity: {
        restaurantName: settings.restaurantName || 'RESTAURANT',
        address:        settings.address        || '',
        phone:          settings.phone          || '',
        gstNumber:      settings.gstNumber      || '',
        fssaiNumber:    settings.fssaiNumber    || '',
        footerMsg:      settings.footerMsg      || 'Thank you! Visit Again \uD83D\uDE4F',
        invoicePrefix:  settings.invoicePrefix  || '',
      },
      meta: {
        date:     sequenceInfo.formattedDate,
        time:     sequenceInfo.formattedTime,
        table:    orderData.table || orderData['table number'] || '-',
        orderId:  orderData.orderId || orderData['order id'] || '-',
        custName: orderData.name || '',
      },
      sequence: {
        invoiceNum:  sequenceInfo.invoiceNum,
        printLabel:  sequenceInfo.printLabel,
        staffName:   sequenceInfo.staffName || '',
      },
      visibility: {
        showGST:    settings.showGST    !== false,
        showPhone:  settings.showPhone  !== false,
        showFssai:  !!settings.showFssai,
        showFooter: settings.showFooter !== false,
        showStaff:  !!settings.showStaff,
      },
      totals: {
        baseSubtotal:  totals.baseSubtotal   || 0,
        modifierTotal: totals.modifierTotalAmt || 0,
        gstAmt:        totals.gstAmt         || 0,
        discountAmt:   totals.discountAmt    || 0,   // [PERMANENT FIX]
        grandTotal:    totals.grandTotal     || 0,
        roundDiff:     totals.roundDiff      || 0,
        gstRate:       settings.gstRate      || 0,
        hasPrices:     hasPrices,
        // [CHARGES FIX v4] generateBillData — totals → orderData → window.currentOrder fallback
        chargesTotal:  (totals.chargesTotal > 0) ? totals.chargesTotal
                         : (orderData.chargesTotal || 0),
        chargesList:   (Array.isArray(totals.chargesList) && totals.chargesList.length > 0)
                         ? totals.chargesList
                         : (Array.isArray(orderData.chargesList) && orderData.chargesList.length > 0
                             ? orderData.chargesList
                             : (typeof window !== 'undefined' && window.currentOrder && Array.isArray(window.currentOrder.chargesList) && window.currentOrder.chargesList.length > 0
                                 ? window.currentOrder.chargesList.slice() : [])),
      },
      items:   items,
      payment: { method: orderData.payment || 'Cash' },
      _raw:           orderData,
      _normalizedAt:  Date.now(),
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  generateBill(orderData, _btn) — async: fetch settings, build bill
  // ═══════════════════════════════════════════════════════════════════
  async function generateBill(orderData, _btn) {
    try {
      // 1. Fetch billSettings — backend first, BillingConfigManager overlay
      var token = (typeof getAuthToken === 'function') ? getAuthToken() : ((typeof getToken === 'function') ? getToken() : '');
      var bs = {};
      var _backendLoaded = false;
      try {
        var settingsRes = await fetch(_getBackendUrl() + '/api/settings', {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        if (settingsRes.ok) {
          var settingsData = await settingsRes.json();
          bs = settingsData.billSettings || {};
          _backendLoaded = true;
          console.log('[PRINT RUNTIME] generateBill() — loaded from /api/settings');
        }
      } catch (_) { /* non-fatal */ }

      // [PRINT RUNTIME] Phase 7B.BILLING.2 — BillingConfigManager is FINAL authority.
      // BCM always wins for ALL billing fields — backend is only used for
      // restaurant name / address / identity fields not stored in BCM.
      // CRITICAL FIX (Phase 7B.BILLING.8): gstRate and taxInclusive must ALWAYS
      // come from BillingConfigManager, never from backend override.
      // Previously the backend merge could silently zero-out gstRate or flip
      // taxInclusive to false, causing GST to disappear from printed bills.
      if (typeof BillingConfigManager !== 'undefined') {
        var _local = BillingConfigManager.getPrintSettings();
        var _bcmRaw = BillingConfigManager.get();
        console.log('[GST STORAGE] generateBill() — BCM gstRate:', _local.gstRate, '| taxInclusive:', _local.taxInclusive, '| gstEnabled:', _bcmRaw.gstEnabled);
        if (!_backendLoaded) {
          bs = _local;
          console.log('[PRINT RUNTIME] generateBill() — backend unavailable, using BillingConfigManager entirely');
        } else {
          // BCM is authoritative for ALL billing fields.
          // Backend only fills in restaurantName / location if BCM doesn't have them.
          bs = Object.assign({}, bs, {
            // GST — BCM is ALWAYS authoritative, no backend override allowed
            gstNumber    : _local.gstNumber    || bs.gstNumber    || '',
            gstRate      : _local.gstRate,                          // BCM ONLY — never backend
            taxInclusive : _local.taxInclusive,                     // BCM ONLY — never backend
            showGST      : _local.showGST      !== false,           // BCM ONLY
            // Restaurant identity — BCM ALWAYS wins (fixes "royal cafe" bug)
            restaurantName : _local.restaurantName || bs.restaurantName || '',
            location       : _local.location       || bs.location       || '',
            // Identity — BCM first, backend as fallback
            fssai        : _local.fssai        || bs.fssai        || '',
            phone        : _local.phone        || bs.phone        || '',
            invoiceHeader: _local.invoiceHeader || bs.invoiceHeader || '',
            showFssai    : _local.showFssai    !== false,
            showPhone    : _local.showPhone    !== false,
            // Footer — BCM first
            footerMsg    : _local.showFooter !== false ? (_local.footerMsg || bs.footerMsg || 'Thank you! Visit Again 🙏') : '',
            showFooter   : _local.showFooter   !== false,
            // Logo — BCM
            logoUrl      : _local.logoUrl      || '',
            showLogo     : _local.showLogo     === true,
          });
          console.log('[PRINT RUNTIME] generateBill() — BCM is authoritative. gstRate:', bs.gstRate, '| taxInclusive:', bs.taxInclusive);
        }
      } else {
        console.warn('[PRINT RUNTIME] generateBill() — BillingConfigManager NOT loaded! GST will use backend values only.');
      }

      // 2. Destructure settings
      var restaurantName = bs.restaurantName || 'Restaurant';
      var address        = bs.location       || '';
      var phone          = bs.phone          || '';
      var gstNumber      = bs.gstNumber      || '';
      var fssaiNumber    = bs.fssai          || '';
      var gstRate        = parseFloat(bs.gstRate) || 0;
      var taxInclusive   = bs.taxInclusive   === true;
      var logoUrl        = bs.logoUrl        || '';
      var invoicePrefix  = bs.invoicePrefix  || '';
      var footerMsg      = bs.footerMsg      || 'Thank you! Visit Again 🙏';
      var datetimeFormat = bs.datetimeFormat || 'DD/MM/YYYY hh:mm A';
      var showLogo  = bs.showLogo  !== undefined ? !!bs.showLogo  : false;
      var showGST   = bs.showGST   !== undefined ? !!bs.showGST   : true;
      var showFssai = bs.showFssai !== undefined ? !!bs.showFssai : true;
      var showStaff = bs.showStaff !== undefined ? !!bs.showStaff : false;
      // Phase 7B.BILLING.5 — restored show flags
      var showPhone  = bs.showPhone  !== undefined ? !!bs.showPhone  : true;
      var showFooter = bs.showFooter !== undefined ? !!bs.showFooter : true;

      // 3. Compute totals — [PRINT USING CANONICAL SNAPSHOT] preferred path
      // Preferred: use pre-computed separated billing fields from window.currentOrder
      // (set by _renderSummary() in counter.js — single authoritative billing source).
      // Fallback: derive from raw total only when canonical fields genuinely absent
      // (e.g. reprint from saved order, dashboard-initiated print, legacy callers).
      var baseSubtotal, modifierTotalAmt, gstAmt, grandTotal, roundDiff, discountAmt;

      if (typeof orderData.baseSubtotal === 'number' && orderData.baseSubtotal >= 0
          && typeof orderData.grandTotal === 'number') {
        // [PRINT USING CANONICAL SNAPSHOT] — all fields read from authoritative snapshot
        baseSubtotal     = orderData.baseSubtotal;
        modifierTotalAmt = typeof orderData.modifierTotal === 'number' ? orderData.modifierTotal : 0;
        gstAmt           = typeof orderData.taxTotal      === 'number' ? orderData.taxTotal      : 0;
        discountAmt      = typeof orderData.discountAmt   === 'number' ? orderData.discountAmt   : 0;  // [PERMANENT FIX]
        grandTotal       = orderData.grandTotal;
        roundDiff        = typeof orderData.roundOffDiff  === 'number' ? orderData.roundOffDiff  : 0;
        console.log('[PRINT USING CANONICAL SNAPSHOT] generateBill() — reading authoritative snapshot.');
        console.log('[DISCOUNT SNAPSHOT] generateBill() — discountAmt:', discountAmt, '| from orderData.discountAmt:', orderData.discountAmt);

        // [PHASE 25.14 SAFETY NET] print-helpers.js — last resort before template render.
        // Agar orderData.discountAmt 0 hai lekin _discountState active hai (counter page),
        // toh rescue karo. Yeh specifically order-lifecycle-engine se aane wale orderForBill
        // mein discountAmt drop hone ka guard hai.
        if (discountAmt === 0 &&
            typeof window !== 'undefined' &&
            typeof window._discountState !== 'undefined' &&
            window._discountState.value > 0 &&
            baseSubtotal > 0) {
          var _phDsType  = window._discountState.type  || 'percent';
          var _phDsValue = window._discountState.value || 0;
          discountAmt = (_phDsType === 'percent')
            ? Math.round(baseSubtotal * _phDsValue / 100 * 100) / 100
            : Math.min(_phDsValue, baseSubtotal);
          console.warn('[PHASE 25.14 SAFETY NET] print-helpers generateBill() — discountAmt rescued:',
            discountAmt, '| type:', _phDsType, '| value:', _phDsValue,
            '| baseSubtotal:', baseSubtotal);
        }
      } else {
        // Fallback: legacy / reprint callers that don't carry separated fields
        // [NO PRINT RECALCULATION] for counter-initiated prints — this path should
        // not be reached when called from _printFinalBill() with window.currentOrder.
        console.warn('[BILLING SNAPSHOT] generateBill() — canonical fields missing, using fallback derivation. orderId:', orderData.orderId);
        modifierTotalAmt = 0;
        discountAmt      = 0;  // [PERMANENT FIX] — zero in fallback path
        roundDiff        = 0;
        var subtotalRaw  = parseFloat(
          orderData._precomputedTotal !== undefined ? orderData._precomputedTotal : orderData.total
        ) || 0;

        if (taxInclusive && gstRate > 0) {
          gstAmt       = parseFloat((subtotalRaw * gstRate / (100 + gstRate)).toFixed(2));
          baseSubtotal = parseFloat((subtotalRaw - gstAmt).toFixed(2));
          grandTotal   = subtotalRaw;
        } else if (!taxInclusive && gstRate > 0) {
          baseSubtotal = subtotalRaw;
          gstAmt       = parseFloat(((baseSubtotal * gstRate) / 100).toFixed(2));
          grandTotal   = parseFloat((baseSubtotal + gstAmt).toFixed(2));
        } else {
          baseSubtotal = subtotalRaw;
          gstAmt       = 0;
          grandTotal   = subtotalRaw;
        }
      }

      // Legacy var alias for downstream receipt-builder compat
      var subtotal = baseSubtotal;

      console.log('[BASE SUBTOTAL]', baseSubtotal, '| [MODIFIER TOTAL]', modifierTotalAmt,
        '| [TAX TOTAL]', gstAmt, '| [ROUND OFF]', roundDiff, '| [GRAND TOTAL]', grandTotal);
      console.log('[GST STORAGE] generateBill() FINAL — gstRate:', gstRate, '% | taxInclusive:', taxInclusive, '| showGST:', showGST, '| baseSubtotal:', baseSubtotal);

      // 4. Invoice number — Phase 7H.3: resolve from InvoiceLifecycleManager
      //  Priority: orderData.invoiceNumber > ILM lookup > legacy prefix fallback
      var rawOrderId = orderData.orderId || '-';
      var invoiceNum = '';
      var printLabel = orderData.printLabel || '';

      if (orderData.invoiceNumber) {
        invoiceNum = orderData.invoiceNumber;
        if (!printLabel && typeof InvoiceLifecycleManager !== 'undefined') {
          try { printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum); } catch (_) {}
        }
        console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from ctx:', invoiceNum, 'printLabel:', printLabel);
      } else if (rawOrderId !== '-' && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          var _ilmBillInv = InvoiceLifecycleManager.getInvoiceNumber(rawOrderId);
          if (_ilmBillInv) {
            invoiceNum = _ilmBillInv;
            if (!printLabel) printLabel = InvoiceLifecycleManager.getPrintLabel(_ilmBillInv);
            console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from ILM:', invoiceNum, 'printLabel:', printLabel);
          }
        } catch (_) {}
      }
      // Legacy fallback
      // CRITICAL: if rawOrderId already IS a formatted bill number (e.g. "BILL-2025-26-0001"
      // set by counter.js _printFinalBill), do NOT prepend invoicePrefix again.
      if (!invoiceNum) {
        var _alreadyFormatted = invoicePrefix && rawOrderId.toUpperCase().indexOf(invoicePrefix.toUpperCase() + '-') === 0;
        invoiceNum = (invoicePrefix && !_alreadyFormatted) ? invoicePrefix + '-' + rawOrderId : rawOrderId;
        console.log('[PRINT SEQUENCE] generateBill() — invoiceNum from legacy fallback:', invoiceNum, '| alreadyFormatted:', _alreadyFormatted);
      }






      // 5. Date / time
      var now = new Date();
      var pad = function(n) { return String(n).padStart(2, '0'); };
      var monthShort = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][now.getMonth()];
      var dd = pad(now.getDate()), mm = pad(now.getMonth() + 1), yyyy = now.getFullYear();
      var HH = pad(now.getHours()), MI = pad(now.getMinutes());
      var h12 = now.getHours() % 12 || 12, ampm = now.getHours() < 12 ? 'AM' : 'PM';
      var hh = pad(h12);
      var formattedDateTime = datetimeFormat
        .replace('DD', dd).replace('MM', mm).replace('YYYY', yyyy)
        .replace('MMM', monthShort)
        .replace('HH', HH).replace('mm', MI)
        .replace('hh', hh).replace('A', ampm);

      // 6. Staff
      var staffName = '';
      if (showStaff) {
        try {
          var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
          if (u && (u.email || u.userId)) staffName = u.userId || u.email || '';
        } catch (_) {}
      }

      // 7. Item rows (hasPrices used by legacy fallback)
      var hasPrices = orderData.items.some(function(i) { return i.price > 0; });

      // ── Phase 16: Derive W from WidthProfiles registry (bill role) ──────────
      var _p16BillProfileId2 = (typeof PrinterConfig !== 'undefined' &&
                                typeof PrinterConfig.getBillWidthProfile === 'function')
        ? PrinterConfig.getBillWidthProfile()
        : 'w80';
      var _p16BillProfile2 = null;
      if (typeof WidthProfiles !== 'undefined' && typeof WidthProfiles.getById === 'function') {
        _p16BillProfile2 = WidthProfiles.getById(_p16BillProfileId2) ||
                           WidthProfiles.getDefault() ||
                           null;
      }
      var _widthProfile20B = _p16BillProfile2 || { id: 'w80', charWidth: 40 };
      var W = _widthProfile20B.charWidth;
      console.log('[generateBill] Phase 16 — billWidthProfile:', _p16BillProfileId2,
        '| charWidth (W):', W,
        '| source:', _p16BillProfile2 ? _p16BillProfile2.id : 'fallback-literal');
      console.log('[BILL WIDTH] profile:', _p16BillProfileId2 || 'w80-fallback');
      console.log('[BILL WIDTH] charWidth:', W);
      // ── End Phase 16 width resolution ───────────────────────────────────────

      // ══════════════════════════════════════════════════════════════════════
      //  8. Phase 20B — Template Engine primary path + legacy fallback
      //
      //  PRIMARY:  generateBillData() → TemplateRenderer.render() → Classic
      //  FALLBACK: original inline receipt-builder (legacy path, preserved)
      //
      //  Fallback triggers when:
      //    • TemplateRenderer not loaded
      //    • TemplateRegistry / ClassicTemplate not loaded
      //    • render() throws an exception
      //    • render() returns empty or a PRINT ERROR receipt
      //
      //  DO NOT remove the legacy path. Migration must be reversible.
      // ══════════════════════════════════════════════════════════════════════

      var lines = '';
      var _templateUsed20B = false;

      // ── STEP 1: Attempt template-engine path ─────────────────────────────
      try {
        var _trAvailable = (typeof TemplateRenderer !== 'undefined' &&
                            typeof TemplateRenderer.render === 'function');
        var _registryAvailable = (typeof TemplateRegistry !== 'undefined' ||
                                  typeof window._TF_TEMPLATE_classic !== 'undefined');

        if (_trAvailable && _registryAvailable) {

          // Build canonical billData from resolved settings + totals
          var _billSettings20B = {
            restaurantName: restaurantName,
            address:        address,
            phone:          phone,
            gstNumber:      gstNumber,
            fssaiNumber:    fssaiNumber,
            footerMsg:      footerMsg,
            showGST:        showGST,
            showPhone:      showPhone,
            showFssai:      showFssai,
            showFooter:     showFooter,
            showStaff:      showStaff,
            gstRate:        gstRate,
            taxInclusive:   taxInclusive,
            invoicePrefix:  invoicePrefix,
            datetimeFormat: datetimeFormat,
          };
          console.log('[CHARGES DEBUG] orderData.chargesList:', JSON.stringify(orderData.chargesList), '| orderData.chargesTotal:', orderData.chargesTotal, '| window.currentOrder.chargesList:', (typeof window !== 'undefined' && window.currentOrder) ? JSON.stringify(window.currentOrder.chargesList) : 'n/a');
          var _billTotals20B = {
            baseSubtotal:    baseSubtotal,
            modifierTotalAmt: modifierTotalAmt,
            gstAmt:          gstAmt,
            discountAmt:     discountAmt,   // [PERMANENT FIX]
            grandTotal:      grandTotal,
            roundDiff:       roundDiff,
            // [CHARGES FIX v4] — orderData → window.currentOrder fallback
            chargesTotal:    (typeof orderData.chargesTotal === 'number' && orderData.chargesTotal > 0)
                               ? orderData.chargesTotal
                               : (typeof _computeTakeawayChargesTotal === 'function' ? _computeTakeawayChargesTotal() : 0),
            chargesList:     (Array.isArray(orderData.chargesList) && orderData.chargesList.length > 0)
                               ? orderData.chargesList
                               : (typeof window !== 'undefined' && window.currentOrder && Array.isArray(window.currentOrder.chargesList) && window.currentOrder.chargesList.length > 0
                                   ? window.currentOrder.chargesList.slice() : [])
          };
          var _billSequence20B = {
            invoiceNum:    invoiceNum,
            printLabel:    printLabel,
            staffName:     staffName,
            formattedDate: formattedDateTime.split(' ')[0],
            formattedTime: formattedDateTime.split(' ').slice(1).join(' ') || '',
          };

          var _billData20B = generateBillData(orderData, _billSettings20B, _billTotals20B, _billSequence20B);

          // Resolve active template id from BillingConfigManager (Phase 21.1 fix)
          // billTemplate is stored in BillingConfigManager.get().billTemplate.
          // PrinterConfig.getTemplateId() does not exist — reading from BCM directly.
          var _activeTemplateId20B = 'classic';
          try {
            if (typeof BillingConfigManager !== 'undefined' &&
                typeof BillingConfigManager.get === 'function') {
              _activeTemplateId20B = BillingConfigManager.get().billTemplate || 'classic';
            }
          } catch (_) {}

          var _rendered20B = TemplateRenderer.render(_billData20B, _widthProfile20B, _activeTemplateId20B);

          if (_rendered20B && _rendered20B.trim() && _rendered20B.indexOf('PRINT ERROR') === -1) {
            lines = _rendered20B;
            _templateUsed20B = true;
            console.log('[TEMPLATE MIGRATION] Using Template:', _activeTemplateId20B,
              '| charWidth:', W, '| output chars:', lines.length);
          } else {
            console.warn('[TEMPLATE MIGRATION] Render returned empty or error — falling back to legacy path.');
          }

        } else {
          console.warn('[TEMPLATE MIGRATION] TemplateRenderer or template globals not available — using legacy fallback.');
        }
      } catch (_tmErr20B) {
        console.error('[TEMPLATE MIGRATION] TemplateRenderer threw — using legacy fallback. Error:',
          _tmErr20B && _tmErr20B.message ? _tmErr20B.message : String(_tmErr20B));
      }

      // ── STEP 2: Legacy fallback (Phase 20B — DO NOT REMOVE) ──────────────
      //  This is the original inline receipt-builder from generateBill().
      //  Reached ONLY when the template engine path above did not produce output.
      if (!_templateUsed20B) {
        console.warn('[TEMPLATE MIGRATION] Fallback Used — building receipt with legacy inline path.');

        var border = '='.repeat(W);
        var dashes = '-'.repeat(W);

        var centre = function(str) {
          str = String(str || '');
          if (str.length >= W) return str.substring(0, W);
          var p = Math.floor((W - str.length) / 2);
          return ' '.repeat(p) + str;
        };
        var lr = function(left, right) {
          left  = String(left  || '');
          right = String(right || '');
          var total = left.length + right.length;
          if (total >= W) return left.substring(0, W - right.length - 1) + ' ' + right;
          return left + ' '.repeat(W - total) + right;
        };

        var halfGST = gstRate / 2;
        // 7M.MODIFIER.PRINT.1: render modifier child lines under parent item
        var itemLines = orderData.items.map(function(item) {
          var sizeTag = item.size ? ' (' + item.size + ')' : '';
          var name    = item.name + sizeTag;
          var qtyStr  = item.qty + 'x';
          var mods    = Array.isArray(item.modifiers) ? item.modifiers : [];

          var parentLine;
          if (hasPrices) {
            var lineTotal = (item.price * item.qty).toFixed(2);
            parentLine = lr('  ' + qtyStr + ' ' + name, 'Rs.' + lineTotal);
          } else {
            parentLine = '  ' + qtyStr + ' ' + name;
          }

          if (mods.length === 0) return parentLine;

          var modLines = mods.map(function(m) {
            var modLabel = '    + ' + (m.name || '');
            if (hasPrices && parseFloat(m.price) > 0) {
              return lr(modLabel, 'Rs.' + parseFloat(m.price).toFixed(2));
            }
            return modLabel;
          });

          return [parentLine].concat(modLines).join('\n');
        }).join('\n');

        lines = [
          '',
          border,
          centre(restaurantName),
          address   ? centre(address)                    : null,
          (showPhone && phone)       ? centre('Tel: ' + phone)          : null,
          (showGST && gstNumber)     ? centre('GSTIN: ' + gstNumber)    : null,
          (showFssai && fssaiNumber) ? centre('FSSAI: ' + fssaiNumber)  : null,
          border,
          centre('** TAX INVOICE **'),
          dashes,
          lr('Invoice : ' + invoiceNum, formattedDateTime.split(' ')[0]),
          lr('Time    : ' + (formattedDateTime.split(' ').slice(1).join(' ') || '—'), 'Table: ' + (orderData.table || '-')),
          (rawOrderId && rawOrderId !== '-' && rawOrderId !== invoiceNum)
            ? lr('Order ID: ' + rawOrderId, '')
            : null,
          (function() {
            if (!printLabel) return null;
            if (printLabel === 'PRINT #1') return centre('Print: PRINT #1');
            var _rpLabel = printLabel.replace(/^PRINT\s+#/i, 'REPRINT #').replace(/^REPRINT\s+#/i, 'REPRINT #');
            if (_rpLabel.indexOf('REPRINT') === -1) _rpLabel = 'REPRINT ' + printLabel;
            return dashes + '\n' + centre('*** ' + _rpLabel + ' ***') + '\n' + dashes;
          }()),
          orderData.name ? lr('Customer: ' + orderData.name, '') : null,
          (showStaff && staffName) ? lr('Staff   : ' + staffName, '') : null,
          dashes,
          hasPrices ? lr('  ITEM', 'AMT (Rs.)') : '  ITEMS',
          itemLines,
          dashes,
          lr('  Subtotal', 'Rs.' + baseSubtotal.toFixed(2)),
          (modifierTotalAmt > 0)
            ? lr('  Modifiers', 'Rs.' + modifierTotalAmt.toFixed(2))
            : null,
          (showGST && gstRate > 0 && gstAmt > 0)
            ? lr('  CGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2)) + '\n' +
              lr('  SGST (' + halfGST.toFixed(1) + '%)', 'Rs.' + (gstAmt / 2).toFixed(2))
            : null,
          (roundDiff && roundDiff !== 0)
            ? lr('  Round Off', (roundDiff >= 0 ? '+' : '') + 'Rs.' + Math.abs(roundDiff).toFixed(2))
            : null,
          // [CHARGES FIX] — har charge ka naam aur amount bill pe alag line pe dikhao
          (function() {
            var _bChargesList  = Array.isArray(orderData.chargesList)  ? orderData.chargesList  : [];
            var _bChargesTotal = typeof orderData.chargesTotal === 'number' ? orderData.chargesTotal : 0;
            if (_bChargesTotal <= 0 || _bChargesList.length === 0) return null;
            return _bChargesList.map(function(c) {
              var _cName = c.label || c.name || 'Charge';
              var _cAmt  = typeof c.amount === 'number' ? c.amount : 0;
              return lr('  ' + _cName, '+Rs.' + _cAmt.toFixed(2));
            }).join('\n');
          }()),
          border,
          lr('  TOTAL', 'Rs.' + grandTotal.toFixed(2)),
          border,
          lr('  Payment', orderData.payment || 'Cash'),
          '',
          showFooter ? centre(footerMsg) : null,
          '',
          '',
        ].filter(function(l) { return l !== null; }).join('\n');
      }

      if (_templateUsed20B) {
        console.log('[TEMPLATE MIGRATION] Render Success — template engine active, legacy path bypassed.');
      }

      // 9. Guards
      if (!_getPrintEnabled()) { console.log('🚫 [generateBill] PRINT_ENABLED=OFF'); return; }
      console.log('📄 [generateBill] PRINT CONTENT:\n' + lines);
      if (!lines || lines.trim() === '') {
        _toast('⚠ Bill content is empty — check order data', 'error');
        if (_btn) { _btn.disabled = false; _btn.textContent = '🧾 Bill'; }
        return;
      }

      console.log('✅ [generateBill] Sending to print agent. showLogo:', showLogo, 'logoUrl set:', !!logoUrl);
      console.log('[PRINT BRANDING] showPhone:', showPhone, 'showFooter:', showFooter, 'showFssai:', showFssai, 'showGST:', showGST);

      // [PRINT RENDER] Phase 7B.BILLING.7 — emit print:rendered (content built, about to send)
      if (typeof eventBus !== 'undefined') {
        try {
          eventBus.emit('print:rendered', {
            billNumber:    orderData.orderId || orderData.billNumber || '-',
            contentLength: lines.length,
            showLogo:      showLogo,
            showGST:       showGST,
            gstRate:       gstRate,
            taxMode:       taxInclusive ? 'inclusive' : 'exclusive',
            ts:            Date.now(),
          });
        } catch (_) {}
      }
      console.log('[PRINT RENDER] print:rendered emitted — lines:', lines.split('\n').length, 'showGST:', showGST, 'showLogo:', showLogo);

      printBill(lines, _btn, showLogo ? logoUrl : '');

    } catch (err) {
      console.error('[generateBill] error:', err);
      throw err;
    }
  }

  // ─── Expose on window ─────────────────────────────────────────────────────
  global.generateKOTText    = generateKOTText;
  global.generateKOT        = generateKOT;
  global.printKOT           = printKOT;
  global.sendToPrinterKOT   = sendToPrinterKOT;
  global.sendKOTToPrint     = sendKOTToPrint;
  global.generateThermalBill = generateThermalBill;
  global.printBill          = printBill;
  global.generateBill       = generateBill;
  global.generateBillData   = generateBillData;   // Phase 20B: data extractor

  // [BILLING CLEANUP] Phase 7B.BILLING.1:
  // Save shared references under _ph* names BEFORE dashboard.js loads.
  // dashboard.js stubs delegate to these so clobbering window.generateBill /
  // window.printBill with stubs does not lose the real implementation.
  global._phGenerateBill = generateBill;
  global._phPrintBill    = printBill;
  console.log('[BILLING RUNTIME] [PRINT CONFIG] print-helpers.js shared generateBill + printBill saved as window._phGenerateBill / window._phPrintBill (Phase 7B.BILLING.1 cleanup).');

  // ── Phase 7B.BILLING.3 + 7B.BILLING.4: Live print config sync ───────────────
  // generateBill() already calls BillingConfigManager.getPrintSettings() on
  // every invocation so no cached state needs invalidating.
  // Phase 7B.BILLING.4 extends this with granular billing:print_runtime_updated
  // and billing:gst_runtime_updated listeners for explicit runtime logging and
  // future extension hooks (e.g. invalidating a print queue, offline job refresh).
  (function _wirePrintConfigSync() {
    function _hook() {
      if (typeof global.eventBus === 'undefined') return;
      // Prevent duplicate registration
      if (global._printHelpersBillingHooked) return;
      global._printHelpersBillingHooked = true;

      // Phase 7B.BILLING.3 — legacy config_updated (emitted by older BCM versions)
      global.eventBus.on('billing:config_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || (envelope && envelope.config) || {};
        console.log('[PRINT CONFIG] billing:config_updated received — print runtime will use new config on next build. GST:', cfg.gstPercent, '%, mode:', cfg.taxMode);
        // generateBill() reads BCM fresh on every call — no invalidation needed.
      });

      global.eventBus.on('billing:gst_updated', function (envelope) {
        var cfg = (envelope && envelope.data) || {};
        console.log('[PRINT CONFIG] billing:gst_updated — new GST rate for print:', cfg.gstPercent + '%');
      });

      // Phase 7B.BILLING.4 — granular runtime events (emitted by BillingModule.save())
      global.eventBus.on('billing:gst_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[PRINT LIVE UPDATE] billing:gst_runtime_updated received in print-helpers — GST:', payload.gstPercent + '%, mode:', payload.taxMode, '| Next generateBill() will use new rate automatically.');
        // No manual cache to bust — generateBill() calls BillingConfigManager.getPrintSettings() fresh.
      });

      global.eventBus.on('billing:print_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[PRINT LIVE UPDATE] billing:print_runtime_updated received — prefix:', payload.invoicePrefix, 'showGST:', payload.showGST, 'showPhone:', payload.showPhone, 'footer updated:', !!payload.invoiceFooter);
        // If there is a pending offline queue job, it will pick up fresh config on retry.
        // Offline queue retry is Phase 7G.5 — stubs exist in thermal-print-runtime.js.
      });

      global.eventBus.on('billing:invoice_runtime_updated', function (payload) {
        if (!payload) return;
        console.log('[INVOICE LIVE UPDATE] billing:invoice_runtime_updated received — prefix:', payload.invoicePrefix, '/ KOT prefix:', payload.kotPrefix, '/ start:', payload.invoiceStart);
        // generateKOTText() reads order.orderId directly — KOT prefix is in BCM.
        // Next bill/KOT build will use the new prefix via BillingConfigManager.
      });

      global.eventBus.on('billing:runtime_connected', function (payload) {
        console.log('[RUNTIME CONNECTED] print-helpers connected to billing runtime (Phase 7B.BILLING.4).', payload && payload.config ? 'GST: ' + payload.config.gstPercent + '%' : '');
      });

      console.log('[PRINT CONFIG] print-helpers billing runtime listeners registered (Phase 7B.BILLING.3 + 7B.BILLING.4).');
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _hook);
    } else {
      setTimeout(_hook, 0);  // defer so eventBus is guaranteed loaded
    }
  })();
  // ── End Phase 7B.BILLING.3 + 7B.BILLING.4 ───────────────────────────────────

  console.log('[print-helpers] ✅ Phase 20B loaded — Template Engine primary path active. generateBillData() + TemplateRenderer.render() wired into generateBill(). Legacy inline path preserved as fallback. USE_NATIVE_PRINTING=' + (typeof USE_NATIVE_PRINTING !== 'undefined' ? USE_NATIVE_PRINTING : false));

}(window));

/* ── theme-helpers.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/theme-helpers.js — TableFlow Centralized Theme Manager
//  Regression fix for Phase 7A extraction.
//
//  Provides:
//    TFTheme.apply(isDark)   — apply dark/light to <body>
//    TFTheme.init()          — restore saved preference + wire toggle button
//    TFTheme.toggle()        — flip current state
//    TFTheme.isDark()        — returns boolean
//
//  Load this file AFTER auth.js but BEFORE any page-level script.
//  Both counter.html and dashboard.html should include it.
//
//  The toggle button must have id="themeToggle" and a child span with
//  id="themeIcon". Both counter.html and dashboard.html already match this.
//
//  Key: 'nga_theme_dark' in localStorage ('1' = dark, '0' = light).
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  var DARK_KEY = 'nga_theme_dark';

  function applyTheme(isDark) {
    document.body.classList.toggle('dark', isDark);

    var icon  = document.getElementById('themeIcon');
    var label = document.getElementById('themeLabel');
    if (icon)  icon.textContent  = isDark ? '☀️' : '🌙';
    if (label) label.textContent = isDark ? 'Light Mode' : 'Dark Mode';

    try { localStorage.setItem(DARK_KEY, isDark ? '1' : '0'); } catch (e) {}
    console.log('[TFTheme] Applied:', isDark ? 'dark' : 'light');
  }

  function isDark() {
    return document.body.classList.contains('dark');
  }

  function toggle() {
    applyTheme(!isDark());
  }

  function init() {
    // 1. Restore saved preference (or use OS preference as fallback)
    var saved = null;
    try { saved = localStorage.getItem(DARK_KEY); } catch (e) {}
    if (saved === '1') {
      applyTheme(true);
    } else if (saved === null && global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches) {
      applyTheme(true);
    } else if (saved === '0') {
      applyTheme(false);
    }
    // saved = null and no dark OS pref → leave as default (light)

    // 2. Wire up toggle button
    function _wire() {
      var btn = document.getElementById('themeToggle');
      if (btn && !btn._tfThemeWired) {
        btn._tfThemeWired = true;
        btn.addEventListener('click', function () { toggle(); });
        console.log('[TFTheme] Toggle button wired.');
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _wire);
    } else {
      _wire();
    }

    console.log('[TFTheme] ✅ init complete. Current mode:', isDark() ? 'dark' : 'light');
  }

  // Auto-init on load so page scripts don't need to call init() explicitly
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    // DOM already ready (script at end of body) — still need button wire,
    // but applyTheme affects body which is always available
    init();
  }

  global.TFTheme = {
    apply:  applyTheme,
    init:   init,
    toggle: toggle,
    isDark: isDark,
  };

  console.log('[theme-helpers] ✅ Shared theme manager loaded.');

}(window));


/* ── session-manager.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/session-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7F.6.1 / 7F.6.4 / 7F.6.5 / 7F.6.6 / 7F.6.7 / 7F.6.8
//
//  WHAT THIS FILE IS:
//    The CENTRALIZED SESSION RUNTIME — single source of truth for active
//    session state, session restore, session expiry, forced logout, and
//    restaurant-scoped session isolation.
//
//    Designed as a pure runtime coordinator that:
//      ✅ Wraps existing auth.js session functions (never replaces them)
//      ✅ Adds multi-device awareness via DeviceSessionManager (if loaded)
//      ✅ Provides refresh-safe, Electron-safe, offline-safe session restore
//      ✅ Supports forced logout and session revocation
//      ✅ Enforces restaurant-scoped session isolation
//      ✅ Emits custom events for any module to react to session changes
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an authentication layer (auth.js owns login/logout/tokens)
//    ✗ Does not bypass or duplicate auth.js — it wraps and extends it
//    ✗ Does not manage routing (RuntimeRouteGuard owns routing)
//    ✗ Does not render any UI
//
//  LOAD ORDER:
//    1. auth.js                   ← required (provides saveSession, clearSession, etc.)
//    2. session-manager.js        ← this file
//    3. device-session-manager.js ← optional, loaded after this file (device tracking)
//    4. runtime-route-guard.js    ← guard pages using TFSession state
//    5. counter.js / table.js / kitchen.js / etc.
//
//  SESSION STRUCTURE (canonical — see 7F.6.1):
//    {
//      sessionId,        — unique 'sess_*' string (from auth.js)
//      userId,           — user identifier
//      restaurantId,     — '' for platform sessions
//      roleId,           — 'cashier' | 'manager' | etc.
//      scope,            — 'platform' | 'restaurant'
//      permissions,      — permission snapshot
//      deviceId,         — current device identifier (from DeviceSessionManager if loaded)
//      deviceName,       — human-readable device label
//      runtimeScope,     — same as scope (alias for legacy callers)
//      active,           — boolean — false = revoked / expired
//      lastActivity,     — epoch timestamp of last interaction
//      createdAt,        — ISO string
//    }
//
//  PUBLIC API:
//    TFSession.current()              → full session snapshot object (or null)
//    TFSession.isActive()             → boolean — session present and not revoked
//    TFSession.isExpired()            → boolean — idle timeout exceeded
//    TFSession.restore()              → restore session from storage (true=ok, false=invalid)
//    TFSession.revoke(reason)         → force-invalidate the session locally
//    TFSession.cleanLogout()          → graceful logout: clear + redirect to login
//    TFSession.assertRestaurant(rid)  → returns false if rid doesn't match session
//    TFSession.getRestaurantId()      → restaurant id from session ('' for platform)
//    TFSession.getUserId()            → user id from session
//    TFSession.getRole()              → role id from session
//    TFSession.getScope()             → 'platform' | 'restaurant'
//    TFSession.can(permission)        → boolean — delegates to auth.js can()
//    TFSession.touch()                → update lastActivity (called by inactivity watcher)
//    TFSession.onRevoke(fn)           → register revoke listener (fn receives reason)
//    TFSession.offRevoke(fn)          → unregister revoke listener
//    TFSession.markRevoked(sessionId) → called by admin-initiated forced logout
//    TFSession.isRevoked(sessionId)   → check if a specific sessionId was revoked
//    TFSession.snapshot()             → JSON-serializable session object
//    TFSession.SESSION_EVENT          → event name constants
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Guards ───────────────────────────────────────────────────────────────
  if (global.TFSession) {
    console.log('[TFSession] Already loaded — skipping re-init. ✅');
    return;
  }

  // ─── Storage keys (must match auth.js TF_KEYS) ───────────────────────────
  var _KEYS = {
    token:        'tf_token',
    user:         'tf_user',
    role:         'role',
    sessionId:    'tf_session_id',
    restaurantId: 'tf_restaurant_id',
    permissions:  'tf_permissions',
    runtimeScope: 'tf_runtime_scope',
    lastActivity: 'tf_last_activity',
    // 7F.6.5 — Revoked session registry (local device)
    revokedSessions: 'tf_revoked_sessions',
  };

  // ─── Event name constants ─────────────────────────────────────────────────
  var SESSION_EVENT = {
    REVOKED:   'tf:session:revoked',    // session was force-invalidated
    EXPIRED:   'tf:session:expired',    // session expired by inactivity
    RESTORED:  'tf:session:restored',   // session successfully restored on page load
    CHANGED:   'tf:session:changed',    // session data changed (role, restaurant, etc.)
    LOGOUT:    'tf:session:logout',     // clean logout initiated
  };

  // ─── Internal state ───────────────────────────────────────────────────────
  var _revokeListeners = [];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _emit(eventName, detail) {
    try {
      global.dispatchEvent(new CustomEvent(eventName, { detail: detail || {} }));
    } catch (_) {}
  }

  function _safeJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; }
  }

  function _now() { return Date.now(); }

  // ─── 7F.6.5 — Revoked session registry ───────────────────────────────────
  // Tracks sessionIds that have been explicitly revoked on this device.
  // Populated by markRevoked() (admin-initiated forced logout or server push).

  function _getRevokedSet() {
    try {
      var raw = localStorage.getItem(_KEYS.revokedSessions);
      if (raw) return new Set(JSON.parse(raw));
    } catch (_) {}
    return new Set();
  }

  function _saveRevokedSet(set) {
    try {
      // Prune to last 50 entries to prevent unbounded growth
      var arr = Array.from(set).slice(-50);
      localStorage.setItem(_KEYS.revokedSessions, JSON.stringify(arr));
    } catch (_) {}
  }

  // ─── Core session read ────────────────────────────────────────────────────

  /**
   * _readRaw()
   * Assembles a full session snapshot from localStorage.
   * Returns null if no token or no user object is present.
   * Never throws.
   */
  function _readRaw() {
    var token = localStorage.getItem(_KEYS.token) || '';
    if (!token) return null;
    var user = _safeJson(_KEYS.user);
    if (!user) return null;

    var role         = localStorage.getItem(_KEYS.role) || (user && user.role) || '';
    var sessionId    = localStorage.getItem(_KEYS.sessionId) || '';
    var restaurantId = localStorage.getItem(_KEYS.restaurantId) ||
                       (user && (user.restaurant_id || user.restaurantId)) || '';
    var scope        = localStorage.getItem(_KEYS.runtimeScope) || 'restaurant';
    var permissions  = _safeJson(_KEYS.permissions) || {};
    var lastActivity = parseInt(localStorage.getItem(_KEYS.lastActivity) || '0', 10);

    // Device info from DeviceSessionManager if available
    var deviceId   = '';
    var deviceName = '';
    if (typeof DeviceSessionManager !== 'undefined') {
      deviceId   = DeviceSessionManager.getDeviceId();
      deviceName = DeviceSessionManager.getDeviceName();
    }

    return {
      sessionId:    sessionId,
      userId:       user.userId || user.email || user.restaurant_id || '',
      restaurantId: scope === 'restaurant' ? restaurantId : '',
      roleId:       role,
      scope:        scope,
      runtimeScope: scope,          // alias for legacy consumers
      permissions:  permissions,
      deviceId:     deviceId,
      deviceName:   deviceName,
      active:       true,
      lastActivity: lastActivity || _now(),
      createdAt:    (user && user.createdAt) || '',
      token:        '[REDACTED]',   // never expose token in snapshot
    };
  }

  // ─── PUBLIC API ───────────────────────────────────────────────────────────

  /**
   * current() → session snapshot | null
   * 7F.6.1 — Central session accessor. Always reflects live localStorage state.
   */
  function current() {
    return _readRaw();
  }

  /**
   * isActive() → boolean
   * 7F.6.1 — True when a valid, non-revoked session is present.
   */
  function isActive() {
    var raw = _readRaw();
    if (!raw) return false;
    // Check local revocation registry
    if (raw.sessionId && isRevoked(raw.sessionId)) return false;
    return true;
  }

  /**
   * isExpired() → boolean
   * 7F.6.8 — True when inactivity timeout has been exceeded.
   * Delegates to auth.js isSessionExpiredByInactivity() when available.
   */
  function isExpired() {
    if (typeof isSessionExpiredByInactivity === 'function') {
      return isSessionExpiredByInactivity();
    }
    // Fallback calculation (mirrors auth.js SESSION_TIMEOUT_MS)
    var timeout = (typeof SESSION_TIMEOUT_MS !== 'undefined') ? SESSION_TIMEOUT_MS : 8 * 60 * 60 * 1000;
    var last = parseInt(localStorage.getItem(_KEYS.lastActivity) || '0', 10);
    if (!last) return false;
    return (_now() - last) > timeout;
  }

  /**
   * restore() → boolean
   * 7F.6.4 — Attempt to restore a session on page load / Electron restart / reconnect.
   *
   * Steps:
   *   1. Check token + user object are present
   *   2. Validate session is not revoked
   *   3. Validate session is not expired by inactivity
   *   4. Validate restaurant scope isolation (restaurant sessions only)
   *   5. Re-build TF_ROLE_CONTEXT if runtime-role-context.js is loaded
   *   6. Emit tf:session:restored
   *   Returns true on success, false when any check fails (caller should re-login).
   */
  function restore() {
    var raw = _readRaw();
    if (!raw) {
      console.log('[TFSession 7F.6.4] No stored session — restore aborted.');
      return false;
    }

    // Step 2 — revocation check
    if (raw.sessionId && isRevoked(raw.sessionId)) {
      console.warn('[TFSession 7F.6.5] Session', raw.sessionId, 'has been revoked — refusing restore.');
      _emit(SESSION_EVENT.REVOKED, { sessionId: raw.sessionId, reason: 'previously_revoked' });
      return false;
    }

    // Step 3 — inactivity expiry
    if (isExpired()) {
      console.warn('[TFSession 7F.6.8] Session expired by inactivity — refusing restore.');
      _emit(SESSION_EVENT.EXPIRED, { sessionId: raw.sessionId });
      // Don't clear session here — let the caller decide (cleanLogout vs just redirect)
      return false;
    }

    // Step 4 — restaurant scope isolation
    if (raw.scope === 'restaurant' && raw.restaurantId) {
      // Validate the restaurant id in storage is consistent
      var storedRid = localStorage.getItem(_KEYS.restaurantId) || '';
      if (storedRid && storedRid !== raw.restaurantId) {
        console.warn('[TFSession 7F.6.6] Restaurant scope mismatch — stored:', storedRid, '| session:', raw.restaurantId);
        _emit(SESSION_EVENT.REVOKED, { sessionId: raw.sessionId, reason: 'scope_mismatch' });
        return false;
      }
    }

    // Step 5 — refresh TF_ROLE_CONTEXT if present
    // runtime-role-context.js builds TF_ROLE_CONTEXT at load time; if the session
    // was restored after a page reload it's already correct, so this is a no-op
    // safety pass that re-validates the context is aligned with stored state.
    if (global.TF_ROLE_CONTEXT && typeof global.TF_ROLE_CONTEXT.role === 'function') {
      var ctxRole = global.TF_ROLE_CONTEXT.role();
      if (ctxRole && ctxRole !== raw.roleId) {
        console.warn('[TFSession 7F.6.8] TF_ROLE_CONTEXT role mismatch — context:', ctxRole, '| storage:', raw.roleId, '— context may be stale.');
        if (typeof global.TF_ROLE_CONTEXT._invalidate === 'function') {
          global.TF_ROLE_CONTEXT._invalidate();
        }
      }
    }

    // Touch activity so restore itself counts as activity
    touch();

    _emit(SESSION_EVENT.RESTORED, { sessionId: raw.sessionId, roleId: raw.roleId, scope: raw.scope });
    console.log('[TFSession 7F.6.4] ✅ Session restored — sessionId:', raw.sessionId, '| role:', raw.roleId, '| scope:', raw.scope);
    return true;
  }

  /**
   * revoke(reason)
   * 7F.6.5 — Force-invalidate the current session on this device.
   * Records the sessionId in the local revocation registry.
   * Notifies all registered listeners.
   * Does NOT redirect — caller must decide what to do next (usually cleanLogout).
   *
   * @param {string} [reason]  — human-readable reason for logging/audit
   */
  function revoke(reason) {
    var raw = _readRaw();
    var sessionId = (raw && raw.sessionId) || localStorage.getItem(_KEYS.sessionId) || 'unknown';
    reason = reason || 'manual_revoke';

    console.warn('[TFSession 7F.6.5] Session revoked — id:', sessionId, '| reason:', reason);

    // Mark in revocation registry
    markRevoked(sessionId);

    // Notify listeners
    _revokeListeners.forEach(function (fn) {
      try { fn(reason, sessionId); } catch (_) {}
    });

    // Emit event
    _emit(SESSION_EVENT.REVOKED, { sessionId: sessionId, reason: reason });

    // Clear device presence if device manager is loaded
    if (typeof DeviceSessionManager !== 'undefined') {
      try { DeviceSessionManager.clearPresence(); } catch (_) {}
    }
  }

  /**
   * cleanLogout(base)
   * 7F.6.5 — Graceful, safe logout flow.
   *   1. Revoke current session (adds to revocation registry)
   *   2. Clear auth.js session data
   *   3. Redirect to login
   *
   * @param {string} [base='..']
   */
  function cleanLogout(base) {
    base = base || '..';
    revoke('clean_logout');

    // Delegate to auth.js clearSession (single source of truth for clearing)
    if (typeof clearSession === 'function') {
      clearSession();
    } else {
      // Fallback if auth.js isn't loaded (shouldn't happen but belt + suspenders)
      [_KEYS.token, _KEYS.user, _KEYS.role, _KEYS.sessionId, _KEYS.restaurantId, _KEYS.permissions, _KEYS.runtimeScope, _KEYS.lastActivity].forEach(function (k) {
        localStorage.removeItem(k);
      });
    }

    _emit(SESSION_EVENT.LOGOUT, { base: base });
    console.log('[TFSession 7F.6.5] Clean logout — redirecting to login.');

    // Redirect
    global.location.replace(base + '/login/login.html');
  }

  /**
   * assertRestaurant(restaurantId) → boolean
   * 7F.6.6 — Validates that the given restaurantId matches the active session.
   * Returns false (never throws) if there is a scope mismatch.
   *
   * @param {string} restaurantId
   * @returns {boolean}
   */
  function assertRestaurant(restaurantId) {
    if (!restaurantId) return false;
    var raw = _readRaw();
    if (!raw) return false;
    // Platform sessions are not scoped to any restaurant
    if (raw.scope === 'platform') return false;
    // Superadmin bypass
    if (raw.roleId === 'superadmin') return true;
    var matches = (raw.restaurantId === restaurantId);
    if (!matches) {
      console.warn('[TFSession 7F.6.6] assertRestaurant FAILED — session:', raw.restaurantId, '| requested:', restaurantId);
    }
    return matches;
  }

  // ─── Simple accessors ─────────────────────────────────────────────────────

  function getRestaurantId() {
    var raw = _readRaw();
    return (raw && raw.restaurantId) || '';
  }

  function getUserId() {
    var raw = _readRaw();
    return (raw && raw.userId) || '';
  }

  function getRole() {
    var raw = _readRaw();
    return (raw && raw.roleId) || '';
  }

  function getScope() {
    var raw = _readRaw();
    return (raw && raw.scope) || 'restaurant';
  }

  /**
   * can(permission) → boolean
   * Delegates to auth.js can() (which uses cached tf_permissions).
   */
  function can(permission) {
    if (typeof window.can === 'function') return window.can(permission);
    var raw = _readRaw();
    if (!raw || !raw.permissions) return false;
    return raw.permissions[permission] === true;
  }

  // ─── Activity tracking ────────────────────────────────────────────────────

  /**
   * touch()
   * 7F.6.8 — Record current timestamp as last activity.
   * Delegates to auth.js touchActivity() when available.
   */
  function touch() {
    if (typeof touchActivity === 'function') {
      touchActivity();
    } else {
      try { localStorage.setItem(_KEYS.lastActivity, _now().toString()); } catch (_) {}
    }
  }

  // ─── Revocation registry ──────────────────────────────────────────────────

  /**
   * markRevoked(sessionId)
   * 7F.6.5 — Add a sessionId to the local revocation registry.
   * Safe to call for any sessionId — does not require the session to be active.
   */
  function markRevoked(sessionId) {
    if (!sessionId) return;
    var set = _getRevokedSet();
    set.add(sessionId);
    _saveRevokedSet(set);
    console.log('[TFSession 7F.6.5] Marked as revoked:', sessionId);
  }

  /**
   * isRevoked(sessionId) → boolean
   * 7F.6.5 — Returns true if the given sessionId is in the revocation registry.
   */
  function isRevoked(sessionId) {
    if (!sessionId) return false;
    return _getRevokedSet().has(sessionId);
  }

  // ─── Event listener management ────────────────────────────────────────────

  /**
   * onRevoke(fn)
   * Register a listener called when any session revocation happens.
   * fn(reason, sessionId)
   */
  function onRevoke(fn) {
    if (typeof fn === 'function') _revokeListeners.push(fn);
  }

  /**
   * offRevoke(fn)
   * Remove a previously registered revoke listener.
   */
  function offRevoke(fn) {
    _revokeListeners = _revokeListeners.filter(function (l) { return l !== fn; });
  }

  // ─── Snapshot ─────────────────────────────────────────────────────────────

  /**
   * snapshot() → JSON-safe object
   * 7F.6.2 — Returns a serializable session snapshot for logging, debugging,
   * or sending to a device-tracking backend.
   * Token is always redacted.
   */
  function snapshot() {
    var raw = _readRaw();
    if (!raw) return null;
    return {
      sessionId:    raw.sessionId,
      userId:       raw.userId,
      restaurantId: raw.restaurantId,
      roleId:       raw.roleId,
      scope:        raw.scope,
      deviceId:     raw.deviceId,
      deviceName:   raw.deviceName,
      active:       isActive(),
      lastActivity: raw.lastActivity,
      createdAt:    raw.createdAt,
    };
  }

  // ─── Phase 7G.2 — Takeaway Draft Persistence (tf_cart) ───────────────────
  // These methods provide the cart crash-recovery layer for Takeaway orders.
  // Table sessions are managed by TableSessionManager — these are Takeaway-only.
  // Drafts NEVER affect reports, analytics, or revenue; they are runtime
  // persistence only and are cleared when an order is finalized or cleared.

  // Phase 36 FIX: cart keys are now tenant-scoped so that signing out of
  // Restaurant A and into Restaurant B never restores Restaurant A's cart.
  // Key format: tf_cart_{restaurantId}  (falls back to tf_cart for single-tenant)
  function _cartKey() {
    var rid = '';
    try {
      rid = localStorage.getItem('tf_restaurant_id') || '';
      if (!rid) {
        var raw = localStorage.getItem('tf_user');
        if (raw) {
          var u = JSON.parse(raw);
          rid = (u && (u.restaurant_id || u.restaurantId)) || '';
        }
      }
    } catch (e) {}
    return rid ? ('tf_cart_' + rid) : 'tf_cart';
  }

  function _cleanExitKey() {
    return _cartKey() + '_clean_exit';
  }

  /**
   * saveCart(items, meta)
   * Persist Takeaway cart items + meta to localStorage for crash recovery.
   * Called by _persistCartDebounced() in counter.js (debounced, 600ms).
   *
   * @param {Array}  items — selectedItems snapshot
   * @param {Object} [meta]  — POS meta (name, phone, table, payment, etc.)
   */
  function saveCart(items, meta) {
    if (!Array.isArray(items)) return;
    try {
      var payload = {
        items:    items,
        meta:     meta || {},
        savedAt:  Date.now(),
        // Draft state flags — for 7G.2 restore engine
        draft:    true,
        state:    'active_draft',
        // Phase 36 FIX: stamp restaurantId so stale cross-tenant carts can be detected
        restaurantId: (function() { try { return localStorage.getItem('tf_restaurant_id') || ''; } catch(e) { return ''; } }()),
      };
      localStorage.setItem(_cartKey(), JSON.stringify(payload));
    } catch (e) {
      console.warn('[TFSession 7G.2] saveCart error:', e);
    }
  }

  /**
   * getCart() → { items, meta, savedAt, draft, state } | null
   * Read the persisted Takeaway cart from localStorage.
   * Returns null if nothing is stored or storage is corrupt.
   */
  function getCart() {
    try {
      var raw = localStorage.getItem(_cartKey());
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items)) return null;
      return parsed;
    } catch (e) {
      console.warn('[TFSession 7G.2] getCart parse error:', e);
      return null;
    }
  }

  /**
   * clearCart()
   * Remove the persisted Takeaway cart (called after finalization or user clear).
   * Safe to call multiple times.
   */
  function clearCart() {
    try {
      localStorage.removeItem(_cartKey());
    } catch (e) {
      console.warn('[TFSession 7G.2] clearCart error:', e);
    }
  }

  /**
   * recoverAfterCrash() → { hadCrash: boolean }
   * Detect whether the previous session ended abnormally (crash / force close).
   *
   * Detection heuristic:
   *   A draft was saved (tf_cart present) but no clean-exit flag was written.
   *   We set the flag on every clean flow (order placed, clear, settlement).
   *   If the flag is absent but tf_cart has items → crash is inferred.
   *
   * @returns {{ hadCrash: boolean }}
   */
  function recoverAfterCrash() {
    try {
      var cart = getCart();
      if (!cart || !cart.items || !cart.items.length) return { hadCrash: false };
      // If the cart was marked as a crash (state !== 'active_draft' or flag absent),
      // treat it as a crash recovery. We flag clean exits by calling clearCart().
      // So presence of items at startup with no clean-exit = inferred crash.
      var cleanExit = localStorage.getItem(_cleanExitKey());
      if (cleanExit) {
        // Previous session exited cleanly; remove the flag for next run
        localStorage.removeItem(_cleanExitKey());
        return { hadCrash: false };
      }
      // Cart present, no clean-exit flag → crashed
      return { hadCrash: true };
    } catch (e) {
      return { hadCrash: false };
    }
  }

  /**
   * markCleanExit()
   * Write a flag before finalizing/clearing so recoverAfterCrash() knows
   * the next load is intentional (not a crash). Called internally by clearCart
   * callers that represent intentional order completion.
   * counter.js calls TFSession.clearCart() on order complete — this is enough.
   */
  function markCleanExit() {
    try {
      localStorage.setItem(_cleanExitKey(), '1');
    } catch (e) {}
  }


  // If startInactivityWatcher is available (auth.js loaded), start it
  // automatically with TFSession.cleanLogout as the expiry callback.
  // Pages that manage their own watcher (counter.js etc.) take precedence —
  // only start here if no watcher has already been started on this page.

  function _autoStartWatcher() {
    if (typeof startInactivityWatcher !== 'function') return;
    // Only start if this page hasn't already started one
    if (global._TF_INACTIVITY_WATCHER_STARTED) return;
    global._TF_INACTIVITY_WATCHER_STARTED = true;
    startInactivityWatcher(function () {
      console.warn('[TFSession 7F.6.8] Inactivity timeout — initiating clean logout.');
      _emit(SESSION_EVENT.EXPIRED, { sessionId: (current() || {}).sessionId || 'unknown' });
      cleanLogout();
    });
  }

  // ─── Listen for forced-logout events from other modules ──────────────────
  // Backend-initiated forced logout can be pushed via a custom event.
  // e.g. from a WebSocket handler: window.dispatchEvent(new CustomEvent('tf:force:logout', { detail: { sessionId: '...' } }))

  global.addEventListener('tf:force:logout', function (e) {
    var targetSession = e && e.detail && e.detail.sessionId;
    var currentSession = localStorage.getItem(_KEYS.sessionId);
    // Only react if this device's session matches the target
    if (targetSession && currentSession && targetSession !== currentSession) return;
    console.warn('[TFSession 7F.6.5] Force-logout event received — revoking session.');
    cleanLogout();
  });

  // Also listen to the existing tf:route:logout event from runtime-role-context.js
  global.addEventListener('tf:route:logout', function () {
    console.warn('[TFSession 7F.6.5] tf:route:logout received — initiating clean logout.');
    cleanLogout();
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.TFSession = {
    // Core state
    current:         current,
    isActive:        isActive,
    isExpired:       isExpired,
    // Lifecycle
    restore:         restore,
    revoke:          revoke,
    cleanLogout:     cleanLogout,
    // Validation
    assertRestaurant: assertRestaurant,
    // Accessors
    getRestaurantId: getRestaurantId,
    getUserId:       getUserId,
    getRole:         getRole,
    getScope:        getScope,
    can:             can,
    // Activity
    touch:           touch,
    // Revocation registry
    markRevoked:     markRevoked,
    isRevoked:       isRevoked,
    // Listeners
    onRevoke:        onRevoke,
    offRevoke:       offRevoke,
    // Snapshot
    snapshot:        snapshot,
    // Phase 7G.2 — Draft cart persistence (Takeaway crash recovery)
    saveCart:           saveCart,
    getCart:            getCart,
    clearCart:          clearCart,
    recoverAfterCrash:  recoverAfterCrash,
    markCleanExit:      markCleanExit,
    // Constants
    SESSION_EVENT:   SESSION_EVENT,
    // Internal (for testing/debug)
    _autoStartWatcher: _autoStartWatcher,
  };

  // ─── Auto-init ────────────────────────────────────────────────────────────
  // Attempt session restore on script load.
  // This is safe to call multiple times — returns false without side-effects
  // when no session is present (e.g. on the login page itself).
  (function _init() {
    var restored = restore();
    if (restored) {
      // Lazily start inactivity watcher for pages that don't manage it themselves.
      // Use setTimeout(0) so other scripts on the page can load first.
      setTimeout(_autoStartWatcher, 0);
    }

    // ── 7F.DISCOUNT.8.7 — Electron minimize/restore + tab visibility ─────
    // When the Electron window or browser tab becomes visible again after being
    // hidden (minimize, Alt+Tab, background tab), re-validate the session so
    // expired or revoked sessions are caught immediately without waiting for
    // the next user action.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;

      // If the session was previously active but is now expired/revoked,
      // fire the appropriate events so UI can react (redirect to login, etc.)
      if (!isActive()) return;                // already gone — nothing to do
      if (isExpired()) {
        console.warn('[TFSession 7F.8.7] Session expired while page was hidden — revoking.');
        revoke('idle_timeout_on_restore');
        return;
      }

      // Session still valid — touch activity so the inactivity counter resets
      touch();
      console.log('[TFSession 7F.8.7] Visibility restored — session valid. role:', getRole());
    });

    // ── 7F.DISCOUNT.8.7 — Cross-tab token removal (fast logout path) ─────
    // If another tab clears the token (e.g. another window's logout), revoke
    // this tab's session immediately rather than waiting for next action.
    window.addEventListener('storage', function (e) {
      if ((e.key === _KEYS.token || e.key === 'authToken') && !e.newValue) {
        if (isActive()) {
          console.warn('[TFSession 7F.8.7] Token removed from another tab — revoking session.');
          revoke('cross_tab_logout');
        }
      }
    });

    console.log(
      '[TFSession 7F.6.1] ✅ Phase 7F.6 Session Manager loaded.',
      '| active:', isActive(),
      '| sessionId:', localStorage.getItem(_KEYS.sessionId) || '(none)',
      '| role:', getRole() || '(none)',
      '| scope:', getScope(),
      '| restaurantId:', getRestaurantId() || 'N/A'
    );
  })();

}(window));

/* ── role-registry.js ── */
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

  
}(window));

/* ── role-priority.js ── */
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
          } else {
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

  
}(window));


/* ── permissions.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/permissions.js — NextGenAutomations POS
//  Phase 7F.4.1 — Central Permission Registry
//  Phase 7F.4.2 — Dynamic Permission Metadata
//
//  WHAT THIS FILE IS:
//    The SINGLE SOURCE OF TRUTH for all permission definitions in the POS.
//    Contains the canonical permission registry with full metadata, plus the
//    authoritative role → permission mapping consumed by PermissionEngine.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an auth layer — does not perform logins or verify tokens
//    ✗ Not an enforcement engine — use PermissionEngine.can() for checks
//    ✗ Does not render UI or make API calls
//
//  LOAD ORDER:
//    1. permissions.js  ← this file  (zero dependencies — always load first)
//    2. role-registry.js
//    3. role-priority.js
//    4. permission-engine.js   (consumes TF_PERMISSIONS + TF_ROLE_PERMISSION_MAP)
//    5. ui-visibility.js
//    6. runtime-route-guard.js
//    7. page scripts
//
//  PERMISSION METADATA SHAPE (7F.4.2):
//    {
//      permissionId   : string  — unique numeric id string (e.g. "P001")
//      permissionKey  : string  — canonical string key (e.g. "settle_payment")
//      label          : string  — human-readable label
//      category       : string  — grouping: 'payment' | 'table' | 'kitchen'
//                                           | 'management' | 'system' | 'platform'
//      runtimeScope   : string  — 'restaurant' | 'platform' | 'any'
//      sensitive      : boolean — true = requires requirePermission() guard
//      active         : boolean — false = disabled (safe minimum applied)
//      description    : string  — extended description for admin UI
//    }
//
//  ROLE → PERMISSION MAP (7F.4.1):
//    TF_ROLE_PERMISSION_MAP maps each role to an array of permissionKey strings.
//    PermissionEngine reads this map exclusively — no hardcoded role checks.
//    Higher roles inherit downward via PermissionEngine._resolveWithInheritance().
//
//  ADDING A FUTURE PERMISSION (e.g. inventory_access, delivery_access):
//    1. Add an entry to TF_PERMISSION_REGISTRY below.
//    2. Add the permissionKey to the relevant role(s) in TF_ROLE_PERMISSION_MAP.
//    3. Done — no other files need changes. PermissionEngine picks it up dynamically.
//
//  ADDING A FUTURE ROLE (e.g. supervisor, franchise_admin):
//    1. Add role metadata to auth.js TF_ROLES + TF_ROLE_METADATA.
//    2. Add role to role-registry.js ROLE_REGISTRY.
//    3. Add role entry to TF_ROLE_PERMISSION_MAP below.
//    4. Done — all consumers update automatically.
//
//  VOCABULARY UNIFICATION (7F.4.1):
//    This registry unifies the two previously parallel permission systems:
//      auth.js TF_ROLE_METADATA.permissions (viewReports, settlement, discount…)
//      permission-engine.js _basePermissions (view_reports, settle_payment…)
//    Both key sets are now present here and bridged. See BRIDGE_MAP below.
//
//  STABILITY (Phase 7F.4.8):
//    • All lookups return safe defaults — never throw
//    • _active flag allows runtime permission disable without code change
//    • Cross-tab desync guard: TF_PERMISSIONS exposed on window for re-read
//    • tf:role:invalidated event triggers permission context refresh
//
//  PUBLIC API:
//    TF_PERMISSIONS                              — permission key constants
//    TF_PERMISSION_REGISTRY                      — full metadata array
//    TF_ROLE_PERMISSION_MAP                      — role → permissionKey[] map
//    PermissionRegistry.get(key)                 → metadata object | null
//    PermissionRegistry.getAll()                 → metadata array
//    PermissionRegistry.getByCategory(cat)       → metadata array
//    PermissionRegistry.getByScope(scope)        → metadata array
//    PermissionRegistry.getActive()              → active-only metadata array
//    PermissionRegistry.getRolePermissions(role) → permissionKey[] (resolved)
//    PermissionRegistry.isSensitive(key)         → boolean
//    PermissionRegistry.bridgeKey(authKey)       → permissionKey | null
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.4.2 — Permission Key Constants ───────────────────────────────────
  //
  // Use these in ALL consuming code instead of raw strings.
  // Example: PermissionEngine.can(TF_PERMISSIONS.SETTLE_PAYMENT)
  //
  // Adding a permission: add constant here + entry in TF_PERMISSION_REGISTRY.

  var TF_PERMISSIONS = {
    // ── Phase 43.3 — Dashboard action permissions ─────────────────────────
    REPRINT_BILL          : 'reprint_bill',         // reprint finalized invoice from dashboard
    VIEW_SENSITIVE_DATA   : 'view_sensitive_data',  // view PII / sensitive order fields
    // ── Phase 43.2 — Counter cart-level action permissions ────────────────
    MODIFY_QUANTITY       : 'modify_quantity',   // +/− qty on cart items
    CANCEL_ITEM           : 'cancel_item',        // ✕ remove an item from cart

    // ── Payment & Billing ─────────────────────────────────────────────────
    SETTLE_PAYMENT        : 'settle_payment',
    SPLIT_BILL            : 'split_bill',
    VOID_BILL             : 'void_bill',
    REOPEN_BILL           : 'reopen_bill',
    APPLY_DISCOUNT        : 'apply_discount',
    HIGH_DISCOUNT_OVERRIDE: 'high_discount_override',
    REFUND                : 'refund',
    PRINT_BILL            : 'print_bill',

    // ── Kitchen & Orders ──────────────────────────────────────────────────
    KITCHEN_ACTIONS       : 'kitchen_actions',
    PRINT_KOT             : 'print_kot',
    // Phase 43.5 — KOT action granularity
    SEND_KOT              : 'send_kot',     // dispatch KOT to kitchen (KOT Only, KOT & Save)
    MODIFY_KOT            : 'modify_kot',   // edit / amend an in-flight KOT (cashier+)
    CANCEL_KOT            : 'cancel_kot',   // cancel / void a KOT (manager+)
    PLACE_ORDERS          : 'place_orders',
    EDIT_ORDER            : 'edit_order',
    DELETE_ORDER_ITEM     : 'delete_order_item',
    CANCEL_ORDER          : 'cancel_order',

    // ── Table Management ──────────────────────────────────────────────────
    TABLE_ACCESS          : 'table_access',
    TRANSFER_TABLE        : 'transfer_table',
    MERGE_TABLE           : 'merge_table',
    MANAGE_TABLES         : 'manage_tables',

    // ── Management & System ───────────────────────────────────────────────
    VIEW_REPORTS          : 'view_reports',
    VIEW_INTELLIGENCE     : 'view_intelligence',
    ACCESS_SETTINGS       : 'access_settings',
    MANAGE_STAFF          : 'manage_staff',
    MANAGE_MENU           : 'manage_menu',
    MANAGE_SETTINGS       : 'manage_settings',

    // ── Platform (SaaS administration — restaurant runtime NEVER gets these) ──
    MANAGE_PLATFORM       : 'manage_platform',
    VIEW_PLATFORM         : 'view_platform',

    // ── Settings sub-sections (admin-level access) ────────────────────────
    MANAGE_ROLES          : 'manage_roles',      // Roles & Permissions tab
    MANAGE_BILLING        : 'manage_billing',    // Billing config tab
    MANAGE_PRINTERS       : 'manage_printers',   // Printer config tab
    MANAGE_PAYMENTS       : 'manage_payments',   // Payment config tab
  };

  // ─── 7F.4.2 — Permission Metadata Registry ───────────────────────────────
  //
  // Full metadata for every permission. This drives:
  //   • admin UI permission listings
  //   • category-based filtering
  //   • scope isolation (restaurant vs platform)
  //   • sensitive action protection (7F.4.4)
  //   • active/disabled runtime toggle

  var TF_PERMISSION_REGISTRY = [

    // ── Payment & Billing ─────────────────────────────────────────────────
    {
      permissionId  : 'P001',
      permissionKey : TF_PERMISSIONS.SETTLE_PAYMENT,
      label         : 'Settle Payment',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Close and settle a bill — receives payment from customer.',
    },
    {
      permissionId  : 'P002',
      permissionKey : TF_PERMISSIONS.SPLIT_BILL,
      label         : 'Split Bill',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Split a bill across multiple guests or payment methods.',
    },
    {
      permissionId  : 'P003',
      permissionKey : TF_PERMISSIONS.VOID_BILL,
      label         : 'Void Bill',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Cancel / void an existing bill. Requires manager authority.',
    },
    {
      permissionId  : 'P004',
      permissionKey : TF_PERMISSIONS.REOPEN_BILL,
      label         : 'Reopen Bill',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Reopen a settled bill for amendment. Requires manager authority.',
    },
    {
      permissionId  : 'P005',
      permissionKey : TF_PERMISSIONS.APPLY_DISCOUNT,
      label         : 'Apply Discount',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Apply standard discount to an order (within configured limits).',
    },
    {
      permissionId  : 'P006',
      permissionKey : TF_PERMISSIONS.HIGH_DISCOUNT_OVERRIDE,
      label         : 'High Discount Override',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Override discount limits above the configured threshold. Manager PIN required.',
    },
    {
      permissionId  : 'P007',
      permissionKey : TF_PERMISSIONS.REFUND,
      label         : 'Issue Refund',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Issue a refund on a settled order.',
    },
    {
      permissionId  : 'P008',
      permissionKey : TF_PERMISSIONS.PRINT_BILL,
      label         : 'Print Bill',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Print the customer-facing bill / receipt.',
    },
    // ── Phase 43.3 — Dashboard Action Permissions ─────────────────────────
    {
      permissionId  : 'P031',
      permissionKey : TF_PERMISSIONS.REPRINT_BILL,
      label         : 'Reprint Bill',
      category      : 'payment',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Reprint a finalized invoice from the Dashboard. Cashier or above.',
    },
    {
      permissionId  : 'P032',
      permissionKey : TF_PERMISSIONS.VIEW_SENSITIVE_DATA,
      label         : 'View Sensitive Data',
      category      : 'management',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'View PII fields (phone, customer name) in order drawer. Cashier or above.',
    },

    // ── Kitchen & Orders ──────────────────────────────────────────────────
    {
      permissionId  : 'P009',
      permissionKey : TF_PERMISSIONS.KITCHEN_ACTIONS,
      label         : 'Kitchen Actions',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Mark orders as preparing, ready, or delayed in the KDS.',
    },
    {
      permissionId  : 'P010',
      permissionKey : TF_PERMISSIONS.PRINT_KOT,
      label         : 'Print KOT',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Print a Kitchen Order Ticket.',
    },
    // Phase 43.5 — KOT action granularity
    {
      permissionId  : 'P010A',
      permissionKey : TF_PERMISSIONS.SEND_KOT,
      label         : 'Send KOT',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Dispatch a Kitchen Order Ticket to the kitchen (KOT Only, KOT & Save).',
    },
    {
      permissionId  : 'P010B',
      permissionKey : TF_PERMISSIONS.MODIFY_KOT,
      label         : 'Modify KOT',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Amend or update an in-flight Kitchen Order Ticket. Cashier or above.',
    },
    {
      permissionId  : 'P010C',
      permissionKey : TF_PERMISSIONS.CANCEL_KOT,
      label         : 'Cancel KOT',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Cancel / void a dispatched KOT. Manager or above.',
    },
    {
      permissionId  : 'P011',
      permissionKey : TF_PERMISSIONS.PLACE_ORDERS,
      label         : 'Place Orders',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Create and submit new orders.',
    },
    {
      permissionId  : 'P012',
      permissionKey : TF_PERMISSIONS.EDIT_ORDER,
      label         : 'Edit Order',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Modify items in an already-placed order.',
    },
    {
      permissionId  : 'P013',
      permissionKey : TF_PERMISSIONS.DELETE_ORDER_ITEM,
      label         : 'Delete Order Item',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Remove an individual item from a placed order.',
    },
    {
      permissionId  : 'P014',
      permissionKey : TF_PERMISSIONS.CANCEL_ORDER,
      label         : 'Cancel Order',
      category      : 'kitchen',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Cancel an entire order. Requires manager authority.',
    },

    // ── Table Management ──────────────────────────────────────────────────
    {
      permissionId  : 'P015',
      permissionKey : TF_PERMISSIONS.TABLE_ACCESS,
      label         : 'Table Access',
      category      : 'table',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'View and interact with the table layout.',
    },
    {
      permissionId  : 'P016',
      permissionKey : TF_PERMISSIONS.TRANSFER_TABLE,
      label         : 'Transfer Table',
      category      : 'table',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Move an active order from one table to another.',
    },
    {
      permissionId  : 'P017',
      permissionKey : TF_PERMISSIONS.MERGE_TABLE,
      label         : 'Merge Table',
      category      : 'table',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Combine two or more tables into a single order.',
    },
    {
      permissionId  : 'P018',
      permissionKey : TF_PERMISSIONS.MANAGE_TABLES,
      label         : 'Manage Tables',
      category      : 'table',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Add, edit, or delete table definitions in settings.',
    },

    // ── Management & System ───────────────────────────────────────────────
    {
      permissionId  : 'P019',
      permissionKey : TF_PERMISSIONS.VIEW_REPORTS,
      label         : 'View Reports',
      category      : 'management',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Access sales and operational reports.',
    },
    {
      permissionId  : 'P020',
      permissionKey : TF_PERMISSIONS.VIEW_INTELLIGENCE,
      label         : 'View Intelligence',
      category      : 'management',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Access the Intelligence analytics panel.',
    },
    {
      permissionId  : 'P021',
      permissionKey : TF_PERMISSIONS.ACCESS_SETTINGS,
      label         : 'Access Settings',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Access the Settings page.',
    },
    {
      permissionId  : 'P022',
      permissionKey : TF_PERMISSIONS.MANAGE_STAFF,
      label         : 'Manage Staff',
      category      : 'management',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Create, edit, and deactivate staff accounts.',
    },
    {
      permissionId  : 'P023',
      permissionKey : TF_PERMISSIONS.MANAGE_MENU,
      label         : 'Manage Menu',
      category      : 'management',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Add, edit, and remove menu items and categories.',
    },
    {
      permissionId  : 'P024',
      permissionKey : TF_PERMISSIONS.MANAGE_SETTINGS,
      label         : 'Manage Settings',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Modify restaurant settings (billing config, branding, tables).',
    },

    // ── Platform ──────────────────────────────────────────────────────────
    {
      permissionId  : 'P025',
      permissionKey : TF_PERMISSIONS.MANAGE_PLATFORM,
      label         : 'Manage Platform',
      category      : 'platform',
      runtimeScope  : 'platform',
      sensitive     : true,
      active        : true,
      description   : 'Create, edit, or suspend restaurants on the SaaS platform.',
    },
    {
      permissionId  : 'P026',
      permissionKey : TF_PERMISSIONS.VIEW_PLATFORM,
      label         : 'View Platform',
      category      : 'platform',
      runtimeScope  : 'platform',
      sensitive     : false,
      active        : true,
      description   : 'Read-only access to platform-level data (support role).',
    },

    // ── Settings sub-sections ─────────────────────────────────────────────
    {
      permissionId  : 'P027',
      permissionKey : TF_PERMISSIONS.MANAGE_ROLES,
      label         : 'Manage Roles & Permissions',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'View and edit role-level permission assignments.',
    },
    {
      permissionId  : 'P028',
      permissionKey : TF_PERMISSIONS.MANAGE_BILLING,
      label         : 'Manage Billing Config',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Configure GST, invoice prefix, and billing display options.',
    },
    {
      permissionId  : 'P029',
      permissionKey : TF_PERMISSIONS.MANAGE_PRINTERS,
      label         : 'Manage Printers',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : 'Assign bill and KOT printers, configure width profiles.',
    },
    {
      permissionId  : 'P030',
      permissionKey : TF_PERMISSIONS.MANAGE_PAYMENTS,
      label         : 'Manage Payments Config',
      category      : 'system',
      runtimeScope  : 'restaurant',
      sensitive     : true,
      active        : true,
      description   : 'Configure Razorpay credentials and online payment settings.',
    },

    // ── Phase 43.2 — Cart item controls (FIX: were missing from registry,
    //    causing isActive() to filter them out for every role) ────────────
    {
      permissionId  : 'P031',
      permissionKey : TF_PERMISSIONS.MODIFY_QUANTITY,
      label         : 'Modify Quantity',
      category      : 'order',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : '+/− quantity buttons on cart items.',
    },
    {
      permissionId  : 'P032',
      permissionKey : TF_PERMISSIONS.CANCEL_ITEM,
      label         : 'Cancel Item',
      category      : 'order',
      runtimeScope  : 'restaurant',
      sensitive     : false,
      active        : true,
      description   : '✕ remove-item button on cart items.',
    },
  ];

  // ─── 7F.4.1 — Role → Permission Map ──────────────────────────────────────
  //
  // Each role lists ONLY the permissions it uniquely owns at its level.
  // PermissionEngine._resolveWithInheritance() walks this map and automatically
  // grants higher roles everything from lower roles in the main chain.
  //
  // INHERITANCE CHAIN (main):
  //   admin/owner(100) ⊃ manager(90) ⊃ cashier(70) ⊃ waiter(40)
  //
  // ISOLATED BRANCHES (no inheritance from main chain):
  //   kitchen  — KDS-only; must NOT inherit billing/settlement permissions
  //   platform — superadmin/platform_admin/platform_staff scope only
  //
  // To add a future role (e.g. supervisor at hierarchy 80):
  //   Add the role between manager and cashier in the map.
  //   PermissionEngine handles the inheritance automatically.

  var TF_ROLE_PERMISSION_MAP = {

    // ── Platform scope — NO restaurant permissions ────────────────────────
    superadmin: [
      TF_PERMISSIONS.MANAGE_PLATFORM,
      TF_PERMISSIONS.VIEW_PLATFORM,
      // Superadmin also gets ALL restaurant permissions when operating in
      // restaurant runtime — resolved at enforcement time by PermissionEngine.
      // Listed here for reference only; enforcement is scope-gated.
    ],

    platform_admin: [
      TF_PERMISSIONS.MANAGE_PLATFORM,
      TF_PERMISSIONS.VIEW_PLATFORM,
    ],

    platform_staff: [
      TF_PERMISSIONS.VIEW_PLATFORM,
    ],

    // ── Restaurant scope — main hierarchy chain ───────────────────────────

    // owner & admin: system-level capabilities (inherit all from manager down)
    owner: [
      TF_PERMISSIONS.ACCESS_SETTINGS,
      TF_PERMISSIONS.MANAGE_SETTINGS,
      TF_PERMISSIONS.MANAGE_STAFF,
      TF_PERMISSIONS.MANAGE_TABLES,
      TF_PERMISSIONS.HIGH_DISCOUNT_OVERRIDE,
      TF_PERMISSIONS.VIEW_INTELLIGENCE,
      TF_PERMISSIONS.MANAGE_MENU,
      TF_PERMISSIONS.MANAGE_ROLES,
      TF_PERMISSIONS.MANAGE_BILLING,
      TF_PERMISSIONS.MANAGE_PRINTERS,
      TF_PERMISSIONS.MANAGE_PAYMENTS,
      // Inherits everything from manager, cashier, waiter via hierarchy
    ],

    admin: [
      TF_PERMISSIONS.ACCESS_SETTINGS,
      TF_PERMISSIONS.MANAGE_SETTINGS,
      TF_PERMISSIONS.MANAGE_STAFF,
      TF_PERMISSIONS.MANAGE_TABLES,
      TF_PERMISSIONS.HIGH_DISCOUNT_OVERRIDE,
      TF_PERMISSIONS.VIEW_INTELLIGENCE,
      TF_PERMISSIONS.MANAGE_MENU,
      TF_PERMISSIONS.MANAGE_ROLES,     // Admin can manage roles & permissions
      TF_PERMISSIONS.MANAGE_BILLING,   // Admin can configure billing
      TF_PERMISSIONS.MANAGE_PRINTERS,  // Admin can configure printers
      TF_PERMISSIONS.MANAGE_PAYMENTS,  // Admin can configure payment settings
      // Inherits everything from manager, cashier, waiter via hierarchy
    ],

    restaurant: [
      // Restaurant Owner — same capability set as admin
      TF_PERMISSIONS.ACCESS_SETTINGS,
      TF_PERMISSIONS.MANAGE_SETTINGS,
      TF_PERMISSIONS.MANAGE_STAFF,
      TF_PERMISSIONS.MANAGE_TABLES,
      TF_PERMISSIONS.HIGH_DISCOUNT_OVERRIDE,
      TF_PERMISSIONS.VIEW_INTELLIGENCE,
      TF_PERMISSIONS.MANAGE_MENU,
      TF_PERMISSIONS.MANAGE_ROLES,
      TF_PERMISSIONS.MANAGE_BILLING,
      TF_PERMISSIONS.MANAGE_PRINTERS,
      TF_PERMISSIONS.MANAGE_PAYMENTS,
      // Inherits everything from manager, cashier, waiter via hierarchy
    ],

    manager: [
      TF_PERMISSIONS.VIEW_REPORTS,
      TF_PERMISSIONS.VOID_BILL,
      TF_PERMISSIONS.REOPEN_BILL,
      TF_PERMISSIONS.REFUND,
      TF_PERMISSIONS.APPLY_DISCOUNT,
      TF_PERMISSIONS.MERGE_TABLE,
      TF_PERMISSIONS.DELETE_ORDER_ITEM,
      TF_PERMISSIONS.CANCEL_ORDER,
      TF_PERMISSIONS.EDIT_ORDER,
      TF_PERMISSIONS.CANCEL_KOT,   // Phase 43.5 — manager+ can cancel in-flight KOTs
      TF_PERMISSIONS.MODIFY_KOT,   // Phase 43.5 — manager inherits modify_kot (also on cashier)
      // Inherits everything from cashier, waiter via hierarchy
    ],

    cashier: [
      TF_PERMISSIONS.SETTLE_PAYMENT,
      TF_PERMISSIONS.SPLIT_BILL,
      TF_PERMISSIONS.PRINT_BILL,
      TF_PERMISSIONS.PRINT_KOT,
      TF_PERMISSIONS.PLACE_ORDERS,
      TF_PERMISSIONS.TRANSFER_TABLE,
      TF_PERMISSIONS.MODIFY_KOT,         // Phase 43.5 — cashier+ can modify KOTs
      TF_PERMISSIONS.REPRINT_BILL,       // Phase 43.3 — dashboard reprint
      TF_PERMISSIONS.VIEW_SENSITIVE_DATA, // Phase 43.3 — view PII in order drawer
      TF_PERMISSIONS.MODIFY_QUANTITY,    // Phase 43.2 — +/- qty buttons on cart items (was missing — bugfix)
      TF_PERMISSIONS.CANCEL_ITEM,        // Phase 43.2 — ✕ remove-item button on cart items (was missing — bugfix)
      // Inherits from waiter via hierarchy
    ],

    waiter: [
      TF_PERMISSIONS.TABLE_ACCESS,
      TF_PERMISSIONS.TRANSFER_TABLE,
      TF_PERMISSIONS.SPLIT_BILL,
      TF_PERMISSIONS.PRINT_KOT,
      TF_PERMISSIONS.SEND_KOT,     // Phase 43.5 — all staff can dispatch KOTs
      TF_PERMISSIONS.PLACE_ORDERS,
    ],

    staff: [
      // Legacy alias — same as waiter for backward compat
      TF_PERMISSIONS.TABLE_ACCESS,
      TF_PERMISSIONS.TRANSFER_TABLE,
      TF_PERMISSIONS.SPLIT_BILL,
      TF_PERMISSIONS.PRINT_KOT,
      TF_PERMISSIONS.SEND_KOT,     // Phase 43.5 — all staff can dispatch KOTs
      TF_PERMISSIONS.PLACE_ORDERS,
    ],

    // ── Isolated branch — no inheritance from main chain ─────────────────
    kitchen: [
      TF_PERMISSIONS.KITCHEN_ACTIONS,
      TF_PERMISSIONS.PRINT_KOT,
      TF_PERMISSIONS.SEND_KOT,     // Phase 43.5 — kitchen staff can dispatch KOTs
    ],
  };

  // ─── 7F.4.1 — auth.js Permission Key Bridge ───────────────────────────────
  //
  // auth.js TF_ROLE_METADATA uses legacy permission key names (camelCase:
  // settlement, discount, voidOrder, viewReports, …). PermissionEngine uses
  // the canonical snake_case keys above. This bridge map allows both systems
  // to coexist without breaking existing calls to TF_AUTH.can() / ctx.can().
  //
  // Consuming code should prefer TF_PERMISSIONS constants going forward.
  // This bridge is maintained for backward-compat of existing runtime pages.

  var TF_PERMISSION_BRIDGE = {
    // auth.js key       → canonical TF_PERMISSIONS key
    'settlement'        : TF_PERMISSIONS.SETTLE_PAYMENT,
    'discount'          : TF_PERMISSIONS.APPLY_DISCOUNT,
    'discountOverride'  : TF_PERMISSIONS.HIGH_DISCOUNT_OVERRIDE,
    'refund'            : TF_PERMISSIONS.REFUND,
    'voidOrder'         : TF_PERMISSIONS.VOID_BILL,
    'placeOrders'       : TF_PERMISSIONS.PLACE_ORDERS,
    'viewKitchen'       : TF_PERMISSIONS.KITCHEN_ACTIONS,
    'viewReports'       : TF_PERMISSIONS.VIEW_REPORTS,
    'viewIntelligence'  : TF_PERMISSIONS.VIEW_INTELLIGENCE,
    'manageStaff'       : TF_PERMISSIONS.MANAGE_STAFF,
    'manageSettings'    : TF_PERMISSIONS.MANAGE_SETTINGS,
    'manageMenu'        : TF_PERMISSIONS.MANAGE_MENU,
    'managePlatform'    : TF_PERMISSIONS.MANAGE_PLATFORM,
    'viewPlatform'      : TF_PERMISSIONS.VIEW_PLATFORM,
  };

  // ─── Internal: build index for O(1) key lookup ───────────────────────────

  var _registryByKey = {};
  for (var i = 0; i < TF_PERMISSION_REGISTRY.length; i++) {
    var entry = TF_PERMISSION_REGISTRY[i];
    _registryByKey[entry.permissionKey] = entry;
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  var PermissionRegistry = {

    /**
     * get(permissionKey) → metadata object | null
     * Returns the full metadata entry for a permission key.
     * Returns null for unknown keys (never throws).
     */
    get: function (key) {
      return _registryByKey[key] || null;
    },

    /**
     * getAll() → metadata array
     * Returns all registered permissions (active and inactive).
     */
    getAll: function () {
      return TF_PERMISSION_REGISTRY.slice();
    },

    /**
     * getActive() → metadata array
     * Returns only permissions where active === true.
     */
    getActive: function () {
      return TF_PERMISSION_REGISTRY.filter(function (p) { return p.active; });
    },

    /**
     * getByCategory(category) → metadata array
     * @param {string} category  'payment' | 'table' | 'kitchen' | 'management' | 'system' | 'platform'
     */
    getByCategory: function (category) {
      return TF_PERMISSION_REGISTRY.filter(function (p) { return p.category === category; });
    },

    /**
     * getByScope(scope) → metadata array
     * @param {string} scope  'restaurant' | 'platform' | 'any'
     */
    getByScope: function (scope) {
      return TF_PERMISSION_REGISTRY.filter(function (p) {
        return p.runtimeScope === scope || p.runtimeScope === 'any';
      });
    },

    /**
     * getRolePermissions(role) → permissionKey[]
     * Returns the BASE (un-inherited) permission keys for a role.
     * Use PermissionEngine.getPermissions(role) for fully-resolved (inherited) list.
     */
    getRolePermissions: function (role) {
      return (TF_ROLE_PERMISSION_MAP[role] || []).slice();
    },

    /**
     * isSensitive(permissionKey) → boolean
     * Returns true if the permission requires extra enforcement (requirePermission guard).
     * Returns false for unknown keys (safe default).
     */
    isSensitive: function (key) {
      var entry = _registryByKey[key];
      return !!(entry && entry.sensitive);
    },

    /**
     * bridgeKey(authJsKey) → permissionKey | null
     * Translates a legacy auth.js permission key to its canonical TF_PERMISSIONS key.
     * Returns null if no mapping exists.
     *
     * Example: PermissionRegistry.bridgeKey('settlement') → 'settle_payment'
     */
    bridgeKey: function (authJsKey) {
      return TF_PERMISSION_BRIDGE[authJsKey] || null;
    },

    /**
     * isActive(permissionKey) → boolean
     * Returns false for disabled or unknown permissions.
     */
    isActive: function (key) {
      var entry = _registryByKey[key];
      return !!(entry && entry.active);
    },
  };

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.TF_PERMISSIONS         = TF_PERMISSIONS;
  global.TF_PERMISSION_REGISTRY = TF_PERMISSION_REGISTRY;
  global.TF_ROLE_PERMISSION_MAP = TF_ROLE_PERMISSION_MAP;
  global.TF_PERMISSION_BRIDGE   = TF_PERMISSION_BRIDGE;
  global.PermissionRegistry     = PermissionRegistry;

  
  // 7F.5.7 — Notify RolePermissionMap that the authoritative permission registry
  // is now available. If RolePermissionMap loaded before permissions.js (out-of-order
  // script tags), trigger a re-resolve so it picks up TF_ROLE_PERMISSION_MAP.
  if (typeof RolePermissionMap !== 'undefined' && typeof RolePermissionMap.reResolve === 'function') {
    RolePermissionMap.reResolve();
      }

}(window));

/* ── role-permission-map.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/role-permission-map.js — NextGenAutomations POS
//  Phase 7F.5 — Role-Permission Mapping System
//
//  7F.5.1 — Central Role-Permission Registry
//  7F.5.2 — Dynamic Permission Assignment
//  7F.5.3 — Runtime Permission Resolution
//  7F.5.4 — Hierarchical Permission Inheritance
//  7F.5.5 — Sensitive Permission Restrictions
//  7F.5.6 — Future Custom Role Mapping
//  7F.5.7 — Existing Runtime Compatibility
//  7F.5.8 — Mapping Stability Pass
//
//  WHAT THIS FILE IS:
//    The SINGLE CONNECTOR between the Role Engine (role-registry.js,
//    role-priority.js, auth.js) and the Permission Engine (permissions.js,
//    permission-engine.js).
//
//    It is the authoritative runtime role → permission resolver.
//    All runtime modules must call RolePermissionMap.resolve(roleId)
//    to get the live, inherited permission set for any role.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a duplicate of permissions.js (that is the registry)
//    ✗ Not a duplicate of permission-engine.js (that is the enforcer)
//    ✗ Not an auth layer — does not verify tokens
//    ✗ Does not render UI
//
//  LOAD ORDER:
//    1. permissions.js          ← TF_PERMISSIONS, TF_ROLE_PERMISSION_MAP
//    2. auth.js                 ← TF_ROLE_METADATA, TF_ROLE_HIERARCHY
//    3. role-registry.js        ← RoleRegistry
//    4. role-priority.js        ← RolePriority
//    5. role-permission-map.js  ← this file  (connects them all)
//    6. permission-engine.js    ← consumes resolved map
//    7. runtime-route-guard.js
//    8. page scripts
//
//  ARCHITECTURE POSITION:
//
//    auth.js (TF_ROLE_METADATA)
//      ↓
//    role-registry.js (RoleRegistry)   role-priority.js (hierarchy)
//      ↓                                     ↓
//    permissions.js (TF_ROLE_PERMISSION_MAP)
//      ↓
//    role-permission-map.js  ← YOU ARE HERE (connects + resolves)
//      ↓
//    permission-engine.js (enforces)
//      ↓
//    counter.js / table.js / kitchen.js / settings.js (consume)
//
//  INHERITANCE MODEL (7F.5.4):
//
//    platform scope (isolated — no restaurant permissions):
//      superadmin(200) > platform_admin(150) > platform_staff(120)
//
//    restaurant scope (main chain — each role inherits all below it):
//      owner(100) = admin(100) = restaurant(100)
//        ↓ inherits ↓
//      manager(90)
//        ↓ inherits ↓
//      cashier(70)
//        ↓ inherits ↓
//      kitchen(50)  [isolated branch — no billing inheritance]
//      waiter(40) = staff(40)
//
//  SENSITIVE PERMISSIONS (7F.5.5 — always requires requirePermission() guard):
//    settle_payment, void_bill, reopen_bill, high_discount_override,
//    refund, manage_staff, manage_settings, manage_platform,
//    delete_order_item, cancel_order
//
//  FUTURE CUSTOM ROLES (7F.5.6):
//    Add to CUSTOM_ROLE_MAP below. Works without ANY other file changes.
//    Example future roles: inventory_manager, delivery_staff,
//    branch_admin, support_user, franchise_admin
//
//  PUBLIC API:
//    RolePermissionMap.resolve(roleId)         → string[]  (full inherited perms)
//    RolePermissionMap.resolveAsObject(roleId) → { perm: true, … }
//    RolePermissionMap.can(roleId, permission) → boolean
//    RolePermissionMap.getSensitive()          → string[]  (sensitive perm keys)
//    RolePermissionMap.isSensitive(key)        → boolean
//    RolePermissionMap.getInheritanceChain(roleId) → roleId[] (from lowest to highest)
//    RolePermissionMap.getCustomRoles()        → string[]
//    RolePermissionMap.addCustomRole(roleId, config) → void
//    RolePermissionMap.reResolve()             → void  (stability pass after restore)
//    RolePermissionMap.ROLES                   → role id constants
//    RolePermissionMap.PERMISSIONS             → permission key constants
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.5.1 — Role ID Constants ──────────────────────────────────────────
  //
  // Mirrors TF_ROLES in auth.js for forward-reference safety.
  // Consuming code should use these instead of raw strings.

  var ROLES = {
    // Platform scope
    SUPERADMIN     : 'superadmin',
    PLATFORM_ADMIN : 'platform_admin',
    PLATFORM_STAFF : 'platform_staff',
    // Restaurant scope
    OWNER          : 'owner',
    ADMIN          : 'admin',
    RESTAURANT     : 'restaurant',
    MANAGER        : 'manager',
    CASHIER        : 'cashier',
    KITCHEN        : 'kitchen',
    WAITER         : 'waiter',
    STAFF          : 'staff',  // legacy alias
  };

  // ─── Permission key alias (from permissions.js when loaded) ──────────────
  var P = (typeof TF_PERMISSIONS !== 'undefined') ? TF_PERMISSIONS : {
    SETTLE_PAYMENT        : 'settle_payment',
    SPLIT_BILL            : 'split_bill',
    VOID_BILL             : 'void_bill',
    REOPEN_BILL           : 'reopen_bill',
    APPLY_DISCOUNT        : 'apply_discount',
    HIGH_DISCOUNT_OVERRIDE: 'high_discount_override',
    REFUND                : 'refund',
    PRINT_BILL            : 'print_bill',
    KITCHEN_ACTIONS       : 'kitchen_actions',
    PRINT_KOT             : 'print_kot',
    // Phase 43.5 — KOT action granularity
    SEND_KOT              : 'send_kot',
    MODIFY_KOT            : 'modify_kot',
    CANCEL_KOT            : 'cancel_kot',
    PLACE_ORDERS          : 'place_orders',
    EDIT_ORDER            : 'edit_order',
    DELETE_ORDER_ITEM     : 'delete_order_item',
    CANCEL_ORDER          : 'cancel_order',
    // Phase 43.2 — Counter cart-level action permissions
    MODIFY_QUANTITY       : 'modify_quantity',   // +/− qty on cart items
    CANCEL_ITEM           : 'cancel_item',        // ✕ remove an item from cart
    // Phase 43.3 — Dashboard action permissions
    REPRINT_BILL          : 'reprint_bill',       // reprint finalized invoice from dashboard
    VIEW_SENSITIVE_DATA   : 'view_sensitive_data',// view PII / sensitive order fields
    TABLE_ACCESS          : 'table_access',
    TRANSFER_TABLE        : 'transfer_table',
    MERGE_TABLE           : 'merge_table',
    MANAGE_TABLES         : 'manage_tables',
    VIEW_REPORTS          : 'view_reports',
    VIEW_INTELLIGENCE     : 'view_intelligence',
    ACCESS_SETTINGS       : 'access_settings',
    MANAGE_STAFF          : 'manage_staff',
    MANAGE_MENU           : 'manage_menu',
    MANAGE_SETTINGS       : 'manage_settings',
    MANAGE_PLATFORM       : 'manage_platform',
    VIEW_PLATFORM         : 'view_platform',
  };

  // ─── 7F.5.5 — Sensitive Permissions ──────────────────────────────────────
  //
  // These permissions MUST be checked via PermissionEngine.requirePermission()
  // or PermissionEngine.requireOverride() before the action executes.
  // Never use a simple boolean check for these — always enforce with UI denial.
  //
  // Adding a future sensitive permission: add its key here only.

  var SENSITIVE_PERMISSIONS = new Set([
    P.SETTLE_PAYMENT,
    P.VOID_BILL,
    P.REOPEN_BILL,
    P.HIGH_DISCOUNT_OVERRIDE,
    P.REFUND,
    P.MANAGE_STAFF,
    P.MANAGE_SETTINGS,
    P.MANAGE_PLATFORM,
    P.DELETE_ORDER_ITEM,
    P.CANCEL_ORDER,
    // Phase 43.3 — Dashboard action permissions
    P.REPRINT_BILL,
    P.VIEW_SENSITIVE_DATA,
    // Phase 43.5 — KOT action permissions
    P.CANCEL_KOT,   // cancel requires manager override
  ]);

  // ─── 7F.5.1 — Hierarchy Map ───────────────────────────────────────────────
  //
  // Authoritative hierarchy for inheritance resolution.
  // Prefers RolePriority / RoleRegistry when loaded (single source of truth).
  // This fallback ensures RolePermissionMap works standalone.

  var _HIERARCHY_FALLBACK = {
    superadmin:     200,
    platform_admin: 150,
    platform_staff: 120,
    owner:          100,
    admin:          100,
    restaurant:     100,
    manager:         90,
    cashier:         70,
    kitchen:         50,
    waiter:          40,
    staff:           40,
  };

  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(roleId);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(roleId);
    return _HIERARCHY_FALLBACK[roleId] || 0;
  }

  // ─── 7F.5.1/7F.5.2 — Base Role-Permission Map ────────────────────────────
  //
  // Each role lists ONLY the permissions it uniquely owns at its hierarchy level.
  // Inheritance (7F.5.4) adds permissions from all lower roles in the chain.
  //
  // Source priority:
  //   1. TF_ROLE_PERMISSION_MAP from permissions.js  (preferred — single source)
  //   2. Inline map below                             (fallback for standalone)
  //
  // DO NOT add permissions here that already exist in TF_ROLE_PERMISSION_MAP.
  // This map is only consulted when permissions.js is not loaded.

  function _getBaseMap() {
    if (typeof TF_ROLE_PERMISSION_MAP !== 'undefined') {
      return TF_ROLE_PERMISSION_MAP;
    }
    // Fallback inline map (mirrors TF_ROLE_PERMISSION_MAP in permissions.js)
    return {
      // ── Platform scope — NO restaurant permissions ──────────────────────
      superadmin    : [P.MANAGE_PLATFORM, P.VIEW_PLATFORM],
      platform_admin: [P.MANAGE_PLATFORM, P.VIEW_PLATFORM],
      platform_staff: [P.VIEW_PLATFORM],

      // ── Restaurant scope — main hierarchy chain ─────────────────────────
      owner: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      admin: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      restaurant: [
        P.ACCESS_SETTINGS, P.MANAGE_SETTINGS, P.MANAGE_STAFF,
        P.MANAGE_TABLES, P.HIGH_DISCOUNT_OVERRIDE,
        P.VIEW_INTELLIGENCE, P.MANAGE_MENU,
      ],
      manager: [
        P.VIEW_REPORTS, P.VOID_BILL, P.REOPEN_BILL,
        P.REFUND, P.APPLY_DISCOUNT, P.MERGE_TABLE,
        P.DELETE_ORDER_ITEM, P.CANCEL_ORDER, P.EDIT_ORDER,
        P.CANCEL_KOT, P.MODIFY_KOT,  // Phase 43.5
      ],
      cashier: [
        P.SETTLE_PAYMENT, P.APPLY_DISCOUNT, P.SPLIT_BILL, P.PRINT_BILL,
        P.PRINT_KOT, P.PLACE_ORDERS, P.TRANSFER_TABLE,
        P.MODIFY_QUANTITY, P.CANCEL_ITEM,  // Phase 43.2 — cart item controls
        P.REPRINT_BILL, P.VIEW_SENSITIVE_DATA,  // Phase 43.3 — dashboard action permissions
        P.MODIFY_KOT,  // Phase 43.5 — cashier+ can modify KOTs
      ],
      waiter: [
        P.TABLE_ACCESS, P.TRANSFER_TABLE,
        P.SPLIT_BILL, P.PRINT_KOT, P.SEND_KOT, P.PLACE_ORDERS,  // Phase 43.5
      ],
      staff: [
        P.TABLE_ACCESS, P.TRANSFER_TABLE,
        P.SPLIT_BILL, P.PRINT_KOT, P.SEND_KOT, P.PLACE_ORDERS,  // Phase 43.5
      ],
      // ── Isolated branch — no inheritance from main chain ────────────────
      kitchen: [P.KITCHEN_ACTIONS, P.PRINT_KOT, P.SEND_KOT],  // Phase 43.5
    };
  }

  // ─── 7F.5.6 — Custom Role Map ─────────────────────────────────────────────
  //
  // Future / franchise-specific roles are registered here without touching
  // any other file. Each entry specifies:
  //   permissions : string[]   own permissions (not inherited unless you set inherit)
  //   inherit     : string     roleId to inherit permissions from (optional)
  //   hierarchy   : number     for override comparisons
  //   isolated    : boolean    true = no automatic inheritance from main chain
  //   runtimeTarget: string   'counter'|'table'|'kitchen'|'services' (optional)
  //
  // EXAMPLE FUTURE ROLES:
  //
  //   inventory_manager: {
  //     permissions: ['inventory_access', 'view_reports'],
  //     inherit: 'cashier',   // inherits cashier's permissions too
  //     hierarchy: 65,
  //     isolated: false,
  //     runtimeTarget: 'services',
  //   },
  //
  //   delivery_staff: {
  //     permissions: ['delivery_access', 'place_orders', 'print_kot'],
  //     isolated: true,       // no main-chain inheritance
  //     hierarchy: 35,
  //     runtimeTarget: 'services',
  //   },
  //
  //   branch_admin: {
  //     permissions: [],      // inherits everything from admin
  //     inherit: 'admin',
  //     hierarchy: 98,
  //     isolated: false,
  //   },

  var CUSTOM_ROLE_MAP = {
    // Add future roles here — zero other files need changes.
    // See examples above.
  };

  // ─── 7F.5.4 — Inheritance Resolver ───────────────────────────────────────
  //
  // Builds the FULL resolved permission set for every role by walking up the
  // hierarchy chain. A role inherits all permissions from every role below it
  // (strictly lower hierarchy value) in the SAME scope chain.
  //
  // ISOLATED BRANCHES (no inheritance from main chain):
  //   kitchen   — KDS only; must NOT inherit billing/settlement
  //   platform  — platform_admin/platform_staff — never get restaurant perms
  //
  // Custom roles with isolated:true also skip main-chain inheritance.
  // Custom roles with inherit:'<roleId>' bootstrap from that role's resolved set.

  var _resolved = null;  // { roleId: { permKey: true } }

  function _resolveAll() {
    var baseMap = _getBaseMap();
    var allRoles = Object.keys(baseMap);

    // Merge custom roles into base map
    for (var cr in CUSTOM_ROLE_MAP) {
      if (!baseMap[cr]) {
        var cfg = CUSTOM_ROLE_MAP[cr];
        baseMap[cr] = (cfg.permissions || []).slice();
        allRoles.push(cr);
      }
    }

    // Categorize roles
    var PLATFORM_ISOLATED = ['superadmin', 'platform_admin', 'platform_staff'];
    var KITCHEN_ISOLATED  = ['kitchen'];
    var CUSTOM_ISOLATED   = Object.keys(CUSTOM_ROLE_MAP).filter(function (r) {
      return CUSTOM_ROLE_MAP[r] && CUSTOM_ROLE_MAP[r].isolated === true;
    });

    var ISOLATED = PLATFORM_ISOLATED.concat(KITCHEN_ISOLATED, CUSTOM_ISOLATED);
    var MAIN_CHAIN = allRoles.filter(function (r) {
      return ISOLATED.indexOf(r) === -1;
    });

    // Sort main chain ascending by hierarchy (lowest first → accumulate upward)
    MAIN_CHAIN.sort(function (a, b) {
      return _getHierarchy(a) - _getHierarchy(b);
    });

    var finalMap = {};

    // ── Main chain: each role gets its own + all below ──────────────────────
    var accumulated = [];
    for (var i = 0; i < MAIN_CHAIN.length; i++) {
      var role    = MAIN_CHAIN[i];
      var ownPerms = (baseMap[role] || []).filter(_isActivePermission);
      // Deduplicate accumulation
      for (var j = 0; j < ownPerms.length; j++) {
        if (accumulated.indexOf(ownPerms[j]) === -1) {
          accumulated.push(ownPerms[j]);
        }
      }
      finalMap[role] = accumulated.slice();
    }

    // ── Isolated branches: own permissions only ─────────────────────────────
    for (var k = 0; k < ISOLATED.length; k++) {
      var iRole = ISOLATED[k];
      finalMap[iRole] = (baseMap[iRole] || []).filter(_isActivePermission);
    }

    // ── Custom roles with inherit: seed from inherited role, add own ────────
    for (var custRole in CUSTOM_ROLE_MAP) {
      var cfg = CUSTOM_ROLE_MAP[custRole];
      if (!cfg.inherit) continue;
      var parentPerms = (finalMap[cfg.inherit] || []).slice();
      var ownCustPerms = (cfg.permissions || []).filter(_isActivePermission);
      var merged = parentPerms.slice();
      for (var pi = 0; pi < ownCustPerms.length; pi++) {
        if (merged.indexOf(ownCustPerms[pi]) === -1) {
          merged.push(ownCustPerms[pi]);
        }
      }
      finalMap[custRole] = merged;
    }

    // ── Convert arrays to lookup objects for O(1) can() checks ─────────────
    var objectMap = {};
    for (var rk in finalMap) {
      var permObj = {};
      var perms   = finalMap[rk];
      for (var pi2 = 0; pi2 < perms.length; pi2++) {
        permObj[perms[pi2]] = true;
      }
      objectMap[rk] = permObj;
    }

    return objectMap;
  }

  function _isActivePermission(permKey) {
    // Delegate to PermissionRegistry when available (7F.4.2 active flag)
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isActive(permKey);
    }
    return true;  // assume active when registry not loaded
  }

  // Initialize on load
  _resolved = _resolveAll();

  // ─── 7F.5.3 — Runtime Permission Resolution ──────────────────────────────
  //
  // At login/runtime: roleId → permissions.
  // Consumed by auth.js saveSession(), permission-engine.js, and runtime pages.

  /**
   * resolve(roleId) → string[]
   * Returns the full resolved (inherited) permission list for a role.
   * Returns [] for unknown roles — safe minimum (never fail-open).
   *
   * @param {string} roleId
   * @returns {string[]}
   */
  function resolve(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    var perms = _resolved[r];
    if (!perms) return [];
    return Object.keys(perms);
  }

  /**
   * resolveAsObject(roleId) → { permissionKey: true, … }
   * Returns O(1) lookup map for hot-path can() checks.
   *
   * @param {string} roleId
   * @returns {Object}
   */
  function resolveAsObject(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    return _resolved[r] ? Object.assign({}, _resolved[r]) : {};
  }

  /**
   * can(roleId, permission) → boolean
   * Check if a role has a specific permission (resolved, including inherited).
   * Bridge: transparently resolves legacy auth.js camelCase keys.
   *
   * @param {string} roleId
   * @param {string} permission
   * @returns {boolean}
   */
  function can(roleId, permission) {
    if (!roleId || !permission) return false;
    var r = (roleId || '').toLowerCase().trim();

    // Bridge legacy camelCase keys → canonical keys
    var resolvedPerm = _bridgePermKey(permission);

    var perms = _resolved[r];
    if (!perms) return false;
    return !!perms[resolvedPerm];
  }

  /**
   * _bridgePermKey(key) → canonical key
   * Translates auth.js legacy permission keys to canonical TF_PERMISSIONS keys.
   * Falls back to PermissionRegistry.bridgeKey() when available.
   * @private
   */
  var _BRIDGE = {
    'settlement'       : 'settle_payment',
    'discount'         : 'apply_discount',
    'discountOverride' : 'high_discount_override',
    'refund'           : 'refund',
    'voidOrder'        : 'void_bill',
    'placeOrders'      : 'place_orders',
    'viewKitchen'      : 'kitchen_actions',
    'viewReports'      : 'view_reports',
    'viewIntelligence' : 'view_intelligence',
    'manageStaff'      : 'manage_staff',
    'manageSettings'   : 'manage_settings',
    'manageMenu'       : 'manage_menu',
    'managePlatform'   : 'manage_platform',
    'viewPlatform'     : 'view_platform',
  };

  function _bridgePermKey(key) {
    if (typeof PermissionRegistry !== 'undefined') {
      var bridged = PermissionRegistry.bridgeKey(key);
      if (bridged) return bridged;
    }
    return _BRIDGE[key] || key;
  }

  // ─── 7F.5.4 — Inheritance Chain Inspector ────────────────────────────────

  /**
   * getInheritanceChain(roleId) → roleId[]
   * Returns the list of roles whose permissions are inherited by roleId,
   * ordered from lowest hierarchy to highest (i.e. lowest to roleId).
   * Useful for debugging and admin UI "this role inherits from…" display.
   *
   * @param {string} roleId
   * @returns {string[]}
   */
  function getInheritanceChain(roleId) {
    var r = (roleId || '').toLowerCase().trim();
    var h = _getHierarchy(r);
    if (!h) return [];

    // Platform and isolated roles have no main-chain inheritance
    var ISOLATED = ['superadmin', 'platform_admin', 'platform_staff', 'kitchen'];
    for (var custRole in CUSTOM_ROLE_MAP) {
      if (CUSTOM_ROLE_MAP[custRole] && CUSTOM_ROLE_MAP[custRole].isolated) {
        ISOLATED.push(custRole);
      }
    }
    if (ISOLATED.indexOf(r) !== -1) return [r];

    var baseMap = _getBaseMap();
    var chain   = Object.keys(baseMap).filter(function (id) {
      return ISOLATED.indexOf(id) === -1 && _getHierarchy(id) <= h;
    });
    chain.sort(function (a, b) { return _getHierarchy(a) - _getHierarchy(b); });
    return chain;
  }

  // ─── 7F.5.5 — Sensitive Permission Helpers ───────────────────────────────

  /**
   * isSensitive(permissionKey) → boolean
   * Returns true if this permission requires requirePermission() enforcement.
   * Delegates to PermissionRegistry.isSensitive() when available.
   *
   * @param {string} permissionKey
   * @returns {boolean}
   */
  function isSensitive(permissionKey) {
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isSensitive(permissionKey);
    }
    return SENSITIVE_PERMISSIONS.has(_bridgePermKey(permissionKey));
  }

  /**
   * getSensitive() → string[]
   * Returns all sensitive permission keys.
   */
  function getSensitive() {
    return Array.from(SENSITIVE_PERMISSIONS);
  }

  // ─── 7F.5.6 — Custom Role Registration ───────────────────────────────────

  /**
   * addCustomRole(roleId, config)
   * Register a future/franchise role at runtime without modifying any other file.
   *
   * config shape:
   *   {
   *     permissions  : string[]   (own permissions at this role's level)
   *     inherit      : string     (optional — bootstrap from this role's resolved set)
   *     hierarchy    : number     (for override comparisons)
   *     isolated     : boolean    (true = no main-chain inheritance)
   *     runtimeTarget: string     (optional — 'counter'|'table'|'kitchen'|'services')
   *     label        : string     (optional — display label)
   *   }
   *
   * After calling addCustomRole(), call RolePermissionMap.reResolve() to apply.
   *
   * @param {string} roleId
   * @param {Object} config
   */
  function addCustomRole(roleId, config) {
    if (!roleId || !config) return;
    var r = roleId.toLowerCase().trim();
    CUSTOM_ROLE_MAP[r] = config;
        // Re-resolve immediately so the new role is available
    _resolved = _resolveAll();
      }

  /**
   * getCustomRoles() → string[]
   * Returns all registered custom role IDs.
   */
  function getCustomRoles() {
    return Object.keys(CUSTOM_ROLE_MAP);
  }

  // ─── 7F.5.8 — Stability Pass ─────────────────────────────────────────────

  /**
   * reResolve()
   * Force a full permission re-resolution.
   * Call after:
   *   - session restore (Electron restart)
   *   - cross-tab storage changes
   *   - operator/role switch
   *   - tf:role:invalidated event
   *
   * Also called automatically on the storage event and tf:role:invalidated.
   */
  function reResolve() {
    _resolved = _resolveAll();
    // Notify PermissionEngine to sync
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine._reResolve === 'function') {
      PermissionEngine._reResolve();
    }
      }

  // ─── 7F.5.7 — Runtime Compatibility Integration ───────────────────────────
  //
  // Integrate with existing systems without breaking them:
  //   • auth.js saveSession() → inject resolved permissions into tf_permissions
  //   • permission-engine.js  → feed resolved map on load
  //   • tf:role:invalidated   → trigger reResolve()
  //   • storage event         → trigger reResolve() on cross-tab role change

  /**
   * getPermissionsForSession(roleId) → object
   * Returns the resolved permission object shaped for auth.js / TF_ROLE_METADATA.permissions.
   * This is the object saved to tf_permissions in localStorage by saveSession().
   *
   * The returned object uses the LEGACY camelCase key format that auth.js, TF_AUTH.can(),
   * and TF_ROLE_CONTEXT.can() expect — so existing runtime pages continue to work.
   *
   * Additionally includes canonical snake_case keys for PermissionEngine.
   *
   * @param {string} roleId
   * @returns {Object}  { settlement: true, viewReports: true, settle_payment: true, … }
   */
  function getPermissionsForSession(roleId) {
    var resolved = resolveAsObject(roleId);

    // Also emit legacy camelCase keys expected by auth.js TF_ROLE_METADATA consumers
    var legacyMap = {
      settle_payment        : 'settlement',
      apply_discount        : 'discount',
      high_discount_override: 'discountOverride',
      refund                : 'refund',
      void_bill             : 'voidOrder',
      place_orders          : 'placeOrders',
      kitchen_actions       : 'viewKitchen',
      view_reports          : 'viewReports',
      view_intelligence     : 'viewIntelligence',
      manage_staff          : 'manageStaff',
      manage_settings       : 'manageSettings',
      manage_menu           : 'manageMenu',
      manage_platform       : 'managePlatform',
      view_platform         : 'viewPlatform',
    };

    var combined = {};
    // Write canonical keys
    for (var k in resolved) {
      combined[k] = true;
    }
    // Write legacy camelCase equivalents for backward compat
    for (var canonical in legacyMap) {
      if (resolved[canonical]) {
        combined[legacyMap[canonical]] = true;
      }
    }

    // Extra: handle auth.js-specific boolean flags
    combined.settlement        = !!resolved['settle_payment'];
    combined.discount          = !!resolved['apply_discount'];
    combined.discountOverride  = !!resolved['high_discount_override'];
    combined.voidOrder         = !!resolved['void_bill'];
    combined.placeOrders       = !!resolved['place_orders'];
    combined.viewKitchen       = !!resolved['kitchen_actions'];
    combined.viewReports       = !!resolved['view_reports'];
    combined.viewIntelligence  = !!resolved['view_intelligence'];
    combined.manageStaff       = !!resolved['manage_staff'];
    combined.manageSettings    = !!resolved['manage_settings'];
    combined.manageMenu        = !!resolved['manage_menu'];
    combined.managePlatform    = !!resolved['manage_platform'];
    combined.viewPlatform      = !!resolved['view_platform'];

    return combined;
  }

  // ─── 7F.5.8 — Stability: auto-reResolve on events ───────────────────────

  // Re-resolve on session role invalidation (e.g. logout, role switch)
  global.addEventListener('tf:role:invalidated', function () {
    _resolved = _resolveAll();
      });

  // Re-resolve on cross-tab storage changes to role / token keys
  global.addEventListener('storage', function (e) {
    var watchKeys = ['role', 'tf_token', 'authToken', 'tf_user', 'tf_permissions'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolved = _resolveAll();
          }
  });

  // ─── Public API ───────────────────────────────────────────────────────────

  var RolePermissionMap = {
    // Resolution
    resolve              : resolve,
    resolveAsObject      : resolveAsObject,
    can                  : can,
    getPermissionsForSession : getPermissionsForSession,

    // Sensitive permission helpers (7F.5.5)
    isSensitive          : isSensitive,
    getSensitive         : getSensitive,

    // Inheritance inspection (7F.5.4)
    getInheritanceChain  : getInheritanceChain,

    // Custom role registration (7F.5.6)
    addCustomRole        : addCustomRole,
    getCustomRoles       : getCustomRoles,

    // Stability pass (7F.5.8)
    reResolve            : reResolve,

    // Constants
    ROLES                : ROLES,
    PERMISSIONS          : P,

    // Internal map (for debugging / testing — do not mutate directly)
    _resolved            : function () { return _resolved; },
    _customRoleMap       : CUSTOM_ROLE_MAP,
  };

  global.RolePermissionMap = RolePermissionMap;

  // ─── Init log ─────────────────────────────────────────────────────────────

  var _roleCount = Object.keys(_resolved).length;
  var _source    = (typeof TF_ROLE_PERMISSION_MAP !== 'undefined')
    ? 'permissions.js TF_ROLE_PERMISSION_MAP ✅'
    : 'inline fallback map ⚠️ (load permissions.js first)';

  
}(window));

/* ── permission-engine.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/permission-engine.js — NextGenAutomations POS
//  Phase 7F.3.4 — Centralized Permission Engine
//  Phase 7F.4.3 — Permission-Based Runtime Access (registry-driven)
//  Phase 7F.4.4 — Sensitive Action Protection
//  Phase 7F.4.7 — Existing Runtime Compatibility
//  Phase 7F.4.8 — Permission Engine Stability Pass
//
//  WHAT THIS FILE IS:
//    The runtime enforcement engine for all permission decisions in the POS.
//    Reads role → permission mappings from permissions.js (single source of
//    truth) and enforces them before any sensitive action is executed.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a permission registry — that is permissions.js
//    ✗ Not a backend auth / RBAC system
//    ✗ Not a JWT validator
//    ✗ Does not replace auth.js token validation
//    Frontend enforcement only — real security lives on the backend.
//
//  LOAD ORDER (Phase 7F.4):
//    1. permissions.js        (TF_PERMISSIONS, TF_ROLE_PERMISSION_MAP, PermissionRegistry)
//    2. role-registry.js      (provides role metadata)
//    3. role-priority.js      (provides hierarchy values)
//    4. staff-manager.js      (staff records)
//    5. current-staff.js      (CurrentStaff.get(), getRole())
//    6. ui-visibility.js      (UIVisibility layer — SEPARATE from enforcement)
//    7. permission-engine.js  ← this file
//    8. page scripts (counter.js, table.js, settings.js, kitchen.js, …)
//
//  PERMISSION TARGETS (from TF_PERMISSIONS in permissions.js):
//    settle_payment        view_reports          access_settings
//    apply_discount        high_discount_override void_bill
//    reopen_bill           transfer_table         merge_table
//    split_bill            manage_staff           manage_tables
//    kitchen_actions       print_bill             print_kot
//    place_orders          edit_order             cancel_order
//    view_intelligence     manage_settings        manage_menu
//
//  ROLE → PERMISSION MAPPING:
//    admin    → ALL permissions
//    manager  → all except manage_staff, manage_tables (can be extended)
//    cashier  → settle_payment, apply_discount, split_bill, print_bill, print_kot, view_reports
//    kitchen  → kitchen_actions, print_kot
//    waiter   → print_kot, split_bill, transfer_table
//    unknown  → [] (empty — safe minimum)
//
//  HIERARCHY INHERITANCE:
//    Higher-priority roles automatically inherit all permissions of lower roles.
//    Order: admin(100) ⊃ manager(90) ⊃ cashier(70) ⊃ waiter(40) / kitchen(50)
//
//  KEY DESIGN RULES:
//    1. NEVER write `if (role === 'admin')` in page code — use PermissionEngine.can()
//    2. Permission visibility (UIVisibility) ≠ Permission enforcement (this file)
//    3. All sensitive actions MUST call PermissionEngine.requirePermission() before executing
//    4. Unknown roles get empty permissions — safe minimum, never fail open
//
//  PUBLIC API:
//    PermissionEngine.can(permission)                → boolean  (current user)
//    PermissionEngine.canRole(role, permission)      → boolean  (any role)
//    PermissionEngine.requirePermission(permission)  → boolean | shows ⛔ UI
//    PermissionEngine.getPermissions(role)           → string[] (all for a role)
//    PermissionEngine.getCurrentPermissions()        → string[] (current user)
//    PermissionEngine.addPermission(role, perm)      → void     (runtime customisation)
//    PermissionEngine.removePermission(role, perm)   → void
//    PermissionEngine.setRolePermissions(role, perms)→ void     (replace entire set)
//    PermissionEngine.PERMISSIONS                    → { ... }  (permission name constants)
//
//  MANAGER OVERRIDE PREPARATION:
//    PermissionEngine.requireOverride(permission, callback)
//    Sensitive actions that will need manager PIN approval call this.
//    Currently falls through to requirePermission(); override modal hooks in future.
//
//  DEBUG LOGGING:
//    [PERMISSION CHECK]   — every permission evaluation
//    [ACCESS GRANTED]     — permission allowed
//    [ACCESS DENIED]      — permission denied
//    [PERMISSION ENGINE]  — lifecycle events
//
//  FUTURE-PROOFING:
//    • custom permissions per franchise/branch: addPermission()
//    • cloud sync:        setRolePermissions() from API response
//    • branch-level:      override role maps per branch at init
//    • manager override:  requireOverride() modal hooks ready
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.4.3 — Permission Name Constants (from Central Registry) ──────────
  //
  // Prefer TF_PERMISSIONS from permissions.js when it is loaded.
  // This engine-local alias is kept for backward-compat and standalone operation.
  //
  // ADDING A NEW PERMISSION: add to permissions.js TF_PERMISSION_REGISTRY
  // + TF_ROLE_PERMISSION_MAP.  No changes needed here.

  var PERMISSIONS = (typeof TF_PERMISSIONS !== 'undefined')
    ? TF_PERMISSIONS
    : {
        ACCESS_SETTINGS       : 'access_settings',
        MANAGE_SETTINGS       : 'manage_settings',
        VIEW_REPORTS          : 'view_reports',
        VIEW_INTELLIGENCE     : 'view_intelligence',
        SETTLE_PAYMENT        : 'settle_payment',
        APPLY_DISCOUNT        : 'apply_discount',
        HIGH_DISCOUNT_OVERRIDE: 'high_discount_override',
        REFUND                : 'refund',
        VOID_BILL             : 'void_bill',
        REOPEN_BILL           : 'reopen_bill',
        TRANSFER_TABLE        : 'transfer_table',
        MERGE_TABLE           : 'merge_table',
        SPLIT_BILL            : 'split_bill',
        MANAGE_STAFF          : 'manage_staff',
        MANAGE_TABLES         : 'manage_tables',
        MANAGE_MENU           : 'manage_menu',
        KITCHEN_ACTIONS       : 'kitchen_actions',
        PRINT_BILL            : 'print_bill',
        PRINT_KOT             : 'print_kot',
        PLACE_ORDERS          : 'place_orders',
        EDIT_ORDER            : 'edit_order',
        DELETE_ORDER_ITEM     : 'delete_order_item',
        CANCEL_ORDER          : 'cancel_order',
        TABLE_ACCESS          : 'table_access',
        MANAGE_PLATFORM       : 'manage_platform',
        VIEW_PLATFORM         : 'view_platform',
      };

  // ─── 7F.4.3 — Base Role Permission Map (Registry-Driven) ─────────────────
  //
  // When permissions.js is loaded, _basePermissions is populated from
  // TF_ROLE_PERMISSION_MAP — the single authoritative source.
  // When permissions.js is absent (standalone / fallback), the local map
  // below is used for backward-compat.
  //
  // DO NOT hardcode permissions in page code. Use PermissionEngine.can().

  var _basePermissions;

  if (typeof TF_ROLE_PERMISSION_MAP !== 'undefined') {
    // 7F.4.3 — Use centralized registry from permissions.js
    _basePermissions = TF_ROLE_PERMISSION_MAP;
      } else {
    // Fallback: inline map for backward-compat (when permissions.js not loaded)
        _basePermissions = {

      // 7F.3.1 — owner: restaurant owner — identical capability set to admin
      owner: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      admin: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      restaurant: [
        'access_settings', 'manage_settings', 'manage_staff', 'manage_tables',
        'high_discount_override', 'view_intelligence', 'manage_menu',
      ],

      manager: [
        'view_reports', 'void_bill', 'reopen_bill', 'refund',
        'apply_discount', 'merge_table', 'delete_order_item',
        'cancel_order', 'edit_order',
      ],

      cashier: [
        'settle_payment', 'apply_discount', 'split_bill', 'print_bill', 'print_kot',
        'place_orders', 'transfer_table',
      ],

      // Kitchen branch: no inheritance from main chain
      kitchen: [
        'kitchen_actions', 'print_kot',
      ],

      waiter: [
        'table_access', 'transfer_table', 'split_bill', 'print_kot', 'place_orders',
      ],

      staff: [
        'table_access', 'transfer_table', 'split_bill', 'print_kot', 'place_orders',
      ],
    };
  }

  // ─── 7F.4.3 — Hierarchy-aware permission resolver ────────────────────────
  //
  // Builds the FULL resolved permission set for each role by walking up the
  // hierarchy. A role inherits all permissions from every role below it
  // (strictly lower hierarchy value).
  //
  // ISOLATED BRANCHES (no inheritance from main chain):
  //   kitchen  — KDS only; must NOT inherit billing/settlement
  //   platform — superadmin/platform_admin/platform_staff SaaS-only scope
  //
  // The resolved map is computed once at load time and cached.
  // Re-resolved on tf:role:invalidated (7F.4.8 stability).

  var _resolvedPermissions = {};  // { roleId: { permKey: true } }

  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(roleId);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(roleId);
    // Extended fallback including owner, restaurant, staff
    var fallback = {
      admin: 100, restaurant: 100, owner: 100,
      manager: 90, cashier: 70, kitchen: 50, waiter: 40, staff: 40,
    };
    return fallback[roleId] || 0;
  }

  // 7F.4.2 — Filter inactive permissions via PermissionRegistry
  function _isActive(permKey) {
    if (typeof PermissionRegistry !== 'undefined') {
      return PermissionRegistry.isActive(permKey);
    }
    return true; // assume active when registry not loaded
  }

  function _resolveWithInheritance() {
    var allRoles = Object.keys(_basePermissions);
    var resolved = {};

    // 7F.4.3 — Isolated branches: roles that do NOT inherit from the main chain
    var ISOLATED_BRANCHES = ['kitchen', 'superadmin', 'platform_admin', 'platform_staff'];
    var MAIN_CHAIN = allRoles.filter(function (r) {
      return ISOLATED_BRANCHES.indexOf(r) === -1;
    });

    // Sort main chain by hierarchy ascending so we accumulate upward
    MAIN_CHAIN.sort(function (a, b) { return _getHierarchy(a) - _getHierarchy(b); });

    // Build main chain with inheritance: each role gets its own + all below it
    var accumulated = [];
    for (var i = 0; i < MAIN_CHAIN.length; i++) {
      var role = MAIN_CHAIN[i];
      // Only accumulate active permissions (7F.4.2)
      var ownPerms = (_basePermissions[role] || []).filter(_isActive);
      accumulated = accumulated.concat(ownPerms);
      // Deduplicate
      var seen = {};
      var deduped = [];
      for (var j = 0; j < accumulated.length; j++) {
        if (!seen[accumulated[j]]) {
          seen[accumulated[j]] = true;
          deduped.push(accumulated[j]);
        }
      }
      accumulated = deduped;
      resolved[role] = accumulated.slice();
    }

    // Isolated branches: only their own permissions, no inheritance
    for (var k = 0; k < ISOLATED_BRANCHES.length; k++) {
      var bRole = ISOLATED_BRANCHES[k];
      if (_basePermissions[bRole]) {
        resolved[bRole] = (_basePermissions[bRole] || []).filter(_isActive);
      }
    }

    // Convert to objects for O(1) lookup
    var final = {};
    for (var roleKey in resolved) {
      var permObj = {};
      var perms   = resolved[roleKey];
      for (var p = 0; p < perms.length; p++) {
        permObj[perms[p]] = true;
      }
      final[roleKey] = permObj;
    }

    return final;
  }

  // Compute on load
  _resolvedPermissions = _resolveWithInheritance();

  // ─── Internal: get current operator role ──────────────────────────────────

  function _getCurrentRole() {
    // 7F.1H — If there is no active session token, return empty string regardless
    // of what localStorage.role may contain (stale data after logout).
    // This prevents permission-engine from granting access based on a dead session.
    const _isLoggedInFn = (typeof isLoggedIn === 'function') ? isLoggedIn : null;
    if (_isLoggedInFn && !_isLoggedInFn()) return '';

    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.getRole === 'function') {
      return CurrentStaff.getRole() || '';
    }
    // Fallback to auth.js
    if (typeof getRole === 'function') return getRole() || '';
    return localStorage.getItem('role') || '';
  }

  /**
   * _isPlatformRole(role) → boolean
   * 7F.1G.5 — Returns true if the role belongs to the platform runtime.
   * Platform roles have NO POS permissions — they operate exclusively on the
   * superadmin panel and must never receive restaurant operational capabilities.
   * @private
   */
  function _isPlatformRole(role) {
    if (typeof isPlatformRuntime === 'function') return isPlatformRuntime(role);
    // Fallback set when auth.js is not loaded
    var PLATFORM = new Set(['superadmin', 'platform_admin', 'platform_staff']);
    return PLATFORM.has((role || '').toLowerCase().trim());
  }

  // ─── Core Permission Check ────────────────────────────────────────────────

  /**
   * canRole(role, permission) → boolean
   * Check if a specific role has a permission.
   * Does NOT depend on the current logged-in user.
   *
   * @param {string} role
   * @param {string} permission
   * @returns {boolean}
   */
  function canRole(role, permission) {
    if (!role || !permission) {
            return false;
    }

    // 7F.1G.5 — Platform roles (superadmin, platform_admin, platform_staff) have
    // zero POS permissions. They are not in _resolvedPermissions by design — the
    // permission engine covers only restaurant operational roles. Return false
    // immediately without logging a misleading "unknown role" message.
    if (_isPlatformRole(role)) {
            return false;
    }

    var rolePerms = _resolvedPermissions[role];
    var result;

    if (!rolePerms) {
      // Unknown role — safe minimum: deny everything
      result = false;
            return result;
    }

    result = !!rolePerms[permission];

    if (result) {
          } else {
          }

    return result;
  }

  /**
   * can(permission) → boolean
   * Check if the CURRENT logged-in operator has a permission.
   * This is the primary method for in-page permission checks.
   *
   * 7F.4.3 — Accepts BOTH canonical keys (settle_payment) AND legacy auth.js
   * keys (settlement, discount). Bridge is transparent to the caller.
   *
   * @param {string} permission
   * @returns {boolean}
   *
   * Example:
   *   if (!PermissionEngine.can('settle_payment')) { showDenied(); return; }
   *   if (!PermissionEngine.can('settlement')) { ... }  // legacy key also works
   */
  function can(permission) {
    // 7F.4.3 — Transparent bridge: translate auth.js legacy key if needed
    var resolvedPerm = permission;
    if (typeof PermissionRegistry !== 'undefined') {
      var bridged = PermissionRegistry.bridgeKey(permission);
      if (bridged) {
                resolvedPerm = bridged;
      }
    } else if (typeof TF_PERMISSION_BRIDGE !== 'undefined' && TF_PERMISSION_BRIDGE[permission]) {
      resolvedPerm = TF_PERMISSION_BRIDGE[permission];
    }

    var role = _getCurrentRole();

    if (!role) {
            return false;
    }

    // 7F.1G.5 — Scoped Permission Validation.
    // Platform-only roles (superadmin) cannot exercise restaurant operational
    // permissions via this engine.  Restaurant permissions like settle_payment,
    // apply_discount etc. are restaurant-runtime only.
    // Superadmin DOES retain their full permission set for platform purposes —
    // this check only blocks them from receiving restaurant-runtime action perms.
    if (typeof isPlatformRuntime === 'function' && isPlatformRuntime(role)) {
      // Platform users may not exercise restaurant operational permissions
      // (settle_payment, apply_discount, kitchen_actions, etc.) through the
      // operational PermissionEngine. They manage restaurants at the platform
      // level, not by operating the POS.
      var RESTAURANT_ONLY_PERMS = [
        'settle_payment', 'apply_discount', 'high_discount_override',
        'void_bill', 'reopen_bill', 'transfer_table', 'merge_table',
        'split_bill', 'kitchen_actions', 'print_bill', 'print_kot',
        'manage_tables', 'place_orders', 'edit_order', 'cancel_order',
        'table_access', 'delete_order_item',
      ];
      if (RESTAURANT_ONLY_PERMS.indexOf(resolvedPerm) !== -1) {
                return false;
      }
    }

    // 7F.4.2 — Active check: disabled permissions are always denied
    if (typeof PermissionRegistry !== 'undefined' && !PermissionRegistry.isActive(resolvedPerm)) {
            return false;
    }

        return canRole(role, resolvedPerm);
  }

  // ─── Permission Enforcement ───────────────────────────────────────────────

  /**
   * requirePermission(permission) → boolean
   * Check the current user's permission AND show ⛔ UI if denied.
   * Call this BEFORE executing any sensitive action.
   *
   * Returns true  → permission granted, action may proceed.
   * Returns false → permission denied, UI shown, action must be aborted.
   *
   * @param {string} permission
   * @param {string} [actionLabel]  Human-readable action name for the denial message
   * @returns {boolean}
   *
   * Example:
   *   if (!PermissionEngine.requirePermission('void_bill', 'Void Bill')) return;
   *   // ... proceed with void
   */
  function requirePermission(permission, actionLabel) {
    var granted = can(permission);

    if (!granted) {
      var label = actionLabel || permission;
      _showAccessDenied(label);
    }

    return granted;
  }

  /**
   * requireOverride(permission, callback, actionLabel)
   *
   * For sensitive actions that will eventually need manager PIN approval.
   * Currently: checks permission + executes callback if granted.
   * Future: if denied, launches manager override PIN modal instead of hard-blocking.
   *
   * @param {string}   permission
   * @param {function} callback     executed if permission granted
   * @param {string}   [actionLabel]
   */
  function requireOverride(permission, callback, actionLabel) {
    var granted = can(permission);

    if (granted) {
            if (typeof callback === 'function') callback();
      return;
    }

    // Future: check if a higher-authority user can approve via PIN here
    // For now: check if current user could get an override from a manager
    var role = _getCurrentRole();
    var canBeOverridden = (
      typeof RolePriority !== 'undefined'
        ? RolePriority.getOverrideChain(role).length > 0
        : false
    );

    if (canBeOverridden) {
            // FUTURE HOOK: launch manager PIN approval modal here
      // ManagerOverrideModal.show({ permission, role, callback });
      _showAccessDenied(actionLabel || permission, true /* overridePending */);
    } else {
            _showAccessDenied(actionLabel || permission);
    }
  }

  // ─── Permission Queries ───────────────────────────────────────────────────

  /**
   * getPermissions(role) → string[]
   * Returns the full resolved permission list for a role.
   *
   * @param {string} role
   * @returns {string[]}
   */
  function getPermissions(role) {
    var rolePerms = _resolvedPermissions[role];
    if (!rolePerms) return [];
    return Object.keys(rolePerms);
  }

  /**
   * getCurrentPermissions() → string[]
   * Returns all permissions for the currently logged-in operator.
   */
  function getCurrentPermissions() {
    return getPermissions(_getCurrentRole());
  }

  // ─── Runtime Customisation ────────────────────────────────────────────────
  //
  // These methods allow franchise/branch-level customisation at runtime.
  // Example: load custom permissions from cloud config and call setRolePermissions().

  /**
   * addPermission(role, permission)
   * Grant an additional permission to a role at runtime.
   * Useful for custom franchise roles or branch-level access.
   *
   * @param {string} role
   * @param {string} permission
   */
  function addPermission(role, permission) {
    if (!role || !permission) return;
    if (!_resolvedPermissions[role]) _resolvedPermissions[role] = {};
    _resolvedPermissions[role][permission] = true;
      }

  /**
   * removePermission(role, permission)
   * Revoke a permission from a role at runtime.
   *
   * @param {string} role
   * @param {string} permission
   */
  function removePermission(role, permission) {
    if (!role || !permission) return;
    if (_resolvedPermissions[role]) {
      delete _resolvedPermissions[role][permission];
          }
  }

  /**
   * setRolePermissions(role, permissionsArray)
   * Replace the entire permission set for a role.
   * Useful for syncing permissions from a cloud config.
   *
   * @param {string}   role
   * @param {string[]} permissionsArray
   */
  function setRolePermissions(role, permissionsArray) {
    if (!role || !Array.isArray(permissionsArray)) return;
    var permObj = {};
    for (var i = 0; i < permissionsArray.length; i++) {
      permObj[permissionsArray[i]] = true;
    }
    _resolvedPermissions[role] = permObj;
      }

  // ─── UI: Access Denied Display ────────────────────────────────────────────
  //
  // Shows a non-silent, clean "⛔ Access Denied" message.
  // Tries multiple UI approaches: toast → alert fallback.
  // Consuming pages can override _showAccessDenied by setting
  //   PermissionEngine._onDenied = function(label, overridePending) { ... }

  function _showAccessDenied(actionLabel, overridePending) {
    var msg = overridePending
      ? '⛔ Access Denied — Manager approval required for: ' + actionLabel
      : '⛔ Access Denied — You don\'t have permission to: ' + actionLabel;

    
    // Allow page-level override of the denial UI
    if (typeof PermissionEngine._onDenied === 'function') {
      PermissionEngine._onDenied(actionLabel, overridePending);
      return;
    }

    // Try showToast (common in this codebase)
    if (typeof showToast === 'function') {
      showToast(msg, 'error');
      return;
    }

    // Try a notification bar pattern (like error-bar in kitchen.html)
    var errorBar = document.getElementById('error-bar');
    if (errorBar) {
      errorBar.textContent = msg;
      errorBar.style.display = 'flex';
      setTimeout(function () { errorBar.style.display = 'none'; }, 4000);
      return;
    }

    // Generic inline toast fallback — creates a temporary element
    _injectDeniedToast(msg);
  }

  function _injectDeniedToast(msg) {
    var el = document.createElement('div');
    el.textContent = msg;
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.style.cssText = [
      'position:fixed',
      'bottom:24px',
      'left:50%',
      'transform:translateX(-50%)',
      'background:#1e1e2e',
      'color:#f87171',
      'border:1px solid #f8717155',
      'border-radius:10px',
      'padding:12px 24px',
      'font-size:14px',
      'font-weight:600',
      'z-index:99999',
      'box-shadow:0 4px 24px rgba(0,0,0,0.4)',
      'pointer-events:none',
      'white-space:nowrap',
    ].join(';');
    document.body.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3500);
  }

  // ─── UIVisibility integration ─────────────────────────────────────────────
  //
  // NOTE: Visibility ≠ Enforcement.
  //
  // UIVisibility controls WHAT IS SHOWN in the UI (hides buttons for roles
  // that don't need them). PermissionEngine controls WHAT IS ALLOWED when
  // an action is actually triggered (guards the execution, not just the display).
  //
  // Both layers are necessary:
  //   UIVisibility  → "manager sees void button; waiter doesn't" (UX)
  //   PermissionEngine → "void_bill action is blocked unless permitted" (enforcement)
  //
  // If UIVisibility is loaded, PermissionEngine syncs permission awareness to it.
  // Pages should NOT duplicate permission logic in UIVisibility.

  function _syncWithUIVisibility() {
    if (typeof UIVisibility === 'undefined') return;
    // If UIVisibility exposes a method to receive permission state, use it.
    // This is a one-way push — UIVisibility reads from PermissionEngine,
    // not the other way around.
    if (typeof UIVisibility.setPermissionEngine === 'function') {
      UIVisibility.setPermissionEngine(PermissionEngine);
          }
  }

  // ─── 7F.4.4 — Enforcement Integration Helpers ────────────────────────────
  //
  // Ready-made wrappers for the most common action-level checks.
  // Import these into counter.js / table.js / settings.js instead of writing
  // can() calls inline — keeps action code clean.
  //
  // SENSITIVE ACTIONS (7F.4.4): requirePermission() shows ⛔ UI on denial.
  // These are the single enforcement layer between the user and the action.
  // Backend validates again — this is defense-in-depth.

  var Actions = {

    /**
     * beforeSettle()
     * Call before any payment settlement action.
     * Returns true if allowed, false + shows denial if not.
     */
    beforeSettle: function () {
      return requirePermission(PERMISSIONS.SETTLE_PAYMENT, 'Settle Payment');
    },

    /**
     * beforeDiscount(isHighDiscount)
     * @param {boolean} isHighDiscount — true if discount % exceeds normal threshold
     */
    beforeDiscount: function (isHighDiscount) {
      var perm = isHighDiscount
        ? PERMISSIONS.HIGH_DISCOUNT_OVERRIDE
        : PERMISSIONS.APPLY_DISCOUNT;
      return requirePermission(perm, isHighDiscount ? 'High Discount Override' : 'Apply Discount');
    },

    /** beforeVoidBill() — sensitive: uses requireOverride (manager approval in future) */
    beforeVoidBill: function () {
      return requireOverride(PERMISSIONS.VOID_BILL, null, 'Void Bill');
    },

    beforeReopenBill: function () {
      return requireOverride(PERMISSIONS.REOPEN_BILL, null, 'Reopen Bill');
    },

    beforeRefund: function () {
      return requireOverride(PERMISSIONS.REFUND, null, 'Issue Refund');
    },

    beforeTransferTable: function () {
      return requirePermission(PERMISSIONS.TRANSFER_TABLE, 'Transfer Table');
    },

    beforeMergeTable: function () {
      return requirePermission(PERMISSIONS.MERGE_TABLE, 'Merge Table');
    },

    beforeSplitBill: function () {
      return requirePermission(PERMISSIONS.SPLIT_BILL, 'Split Bill');
    },

    beforePrintBill: function () {
      return requirePermission(PERMISSIONS.PRINT_BILL, 'Print Bill');
    },

    beforePrintKot: function () {
      return requirePermission(PERMISSIONS.PRINT_KOT, 'Print KOT');
    },

    beforeKitchenAction: function () {
      return requirePermission(PERMISSIONS.KITCHEN_ACTIONS, 'Kitchen Action');
    },

    beforePlaceOrder: function () {
      return requirePermission(PERMISSIONS.PLACE_ORDERS, 'Place Order');
    },

    beforeEditOrder: function () {
      return requirePermission(PERMISSIONS.EDIT_ORDER, 'Edit Order');
    },

    beforeDeleteOrderItem: function () {
      return requireOverride(PERMISSIONS.DELETE_ORDER_ITEM, null, 'Delete Order Item');
    },

    beforeCancelOrder: function () {
      return requireOverride(PERMISSIONS.CANCEL_ORDER, null, 'Cancel Order');
    },

    beforeAccessSettings: function () {
      return requirePermission(PERMISSIONS.ACCESS_SETTINGS, 'Settings');
    },

    beforeManageSettings: function () {
      return requirePermission(PERMISSIONS.MANAGE_SETTINGS, 'Manage Settings');
    },

    beforeViewReports: function () {
      return requirePermission(PERMISSIONS.VIEW_REPORTS, 'View Reports');
    },

    beforeViewIntelligence: function () {
      return requirePermission(PERMISSIONS.VIEW_INTELLIGENCE, 'Intelligence Panel');
    },

    beforeManageStaff: function () {
      return requirePermission(PERMISSIONS.MANAGE_STAFF, 'Manage Staff');
    },

    beforeManageTables: function () {
      return requirePermission(PERMISSIONS.MANAGE_TABLES, 'Manage Tables');
    },

    beforeManageMenu: function () {
      return requirePermission(PERMISSIONS.MANAGE_MENU, 'Manage Menu');
    },
  };

  // ─── Expose globally ──────────────────────────────────────────────────────

  var PermissionEngine = {
    // Permission name constants (from registry when available, else local)
    PERMISSIONS          : PERMISSIONS,

    // 7F.4.1 — Reference to centralized registry
    registry             : (typeof PermissionRegistry !== 'undefined') ? PermissionRegistry : null,

    // Core check methods
    can                  : can,
    canRole              : canRole,

    // Enforcement
    requirePermission    : requirePermission,
    requireOverride      : requireOverride,

    // Query helpers
    getPermissions       : getPermissions,
    getCurrentPermissions: getCurrentPermissions,

    // Runtime customisation (franchise / cloud sync)
    addPermission        : addPermission,
    removePermission     : removePermission,
    setRolePermissions   : setRolePermissions,

    // Pre-built action enforcement helpers (7F.4.4)
    Actions              : Actions,

    // Phase 43.7-R2 — Server toggle application
    // Called by PermissionSync after fetching fresh rolesPermissions from the server.
    // Overlays MongoDB toggle values (true/false) on top of the already-resolved
    // permission map so hierarchy-based defaults still apply when no toggle exists.
    //
    // @param {Object} rolesPermissions  — server response shape: { cashier: { print_bill: false, … }, … }
    applyServerToggles: function (rolesPermissions) {
      if (!rolesPermissions || typeof rolesPermissions !== 'object') return;

      var roles = Object.keys(rolesPermissions);
      if (roles.length === 0) return;

      for (var i = 0; i < roles.length; i++) {
        var roleId  = roles[i];
        var toggles = rolesPermissions[roleId];
        if (!toggles || typeof toggles !== 'object') continue;

        // Ensure the role slot exists (may not exist if it's not in _basePermissions)
        if (!_resolvedPermissions[roleId]) _resolvedPermissions[roleId] = {};

        var permKeys = Object.keys(toggles);
        for (var j = 0; j < permKeys.length; j++) {
          var permKey = permKeys[j];
          if (toggles[permKey] === false) {
            // Admin explicitly disabled this permission — remove it
            delete _resolvedPermissions[roleId][permKey];
          } else if (toggles[permKey] === true) {
            // Admin explicitly enabled this permission — add it
            _resolvedPermissions[roleId][permKey] = true;
          }
          // undefined / null → leave hierarchy-resolved value unchanged
        }
      }

      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      
      // Notify guards so they re-evaluate buttons immediately
      try {
        if (typeof global.dispatchEvent === 'function') {
          global.dispatchEvent(new CustomEvent('tf:permissions:synced'));
        }
      } catch (_) {}
    },

    // Phase 43.7-R2 — Reload from server and re-apply.
    // Called by PermissionSync after detecting a version change.
    // Also called by settings.js _persist() after a successful save.
    reload: function () {
      var token = (typeof _tfToken === 'function')
        ? _tfToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');

      var base;
      try {
        base = (typeof tfApiBase === 'function') ? tfApiBase() : '';
      } catch (_) {
        base = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
          ? 'http://localhost:3000' : window.location.origin;
      }

      if (!token || !base) {
                return;
      }

      fetch(base + '/api/roles-permissions', {
        method: 'GET',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (data.rolesPermissions) {
          // Re-resolve from scratch so removed toggles pick up hierarchy defaults again
          _resolvedPermissions = _resolveWithInheritance();
          PermissionEngine._resolvedPermissions = _resolvedPermissions;
          PermissionEngine.applyServerToggles(data.rolesPermissions);
        }
        // Update the stored version so PermissionSync stays in sync
        if (typeof data.version === 'number') {
          try { localStorage.setItem('tf_permissions_version', String(data.version)); } catch (_) {}
        }
              })
      .catch(function (err) {
              });
    },

    // Internals exposed for testing / debugging
    _resolvedPermissions : _resolvedPermissions,
    _getCurrentRole      : _getCurrentRole,

    // 7F.4.8 — Stability: force re-resolve (call after session restore)
    _reResolve: function () {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
          },
  };

  global.PermissionEngine = PermissionEngine;

  // ─── Post-load setup ──────────────────────────────────────────────────────

  // Sync with UIVisibility once everything has loaded
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _syncWithUIVisibility);
  } else {
    setTimeout(_syncWithUIVisibility, 0);
  }

  // Re-resolve when operator changes (cross-tab or PIN login)
  if (typeof eventBus !== 'undefined') {
    eventBus.on('OPERATOR_CHANGED', function () {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
          });
  }

  // 7F.4.8 — Re-resolve permissions on session invalidation.
  // Prevents stale permission state after logout/role-switch/Electron restart.
  global.addEventListener('tf:role:invalidated', function () {
    _resolvedPermissions = _resolveWithInheritance();
    PermissionEngine._resolvedPermissions = _resolvedPermissions;
      });

  // 7F.4.8 — Re-resolve on cross-tab session changes.
  global.addEventListener('storage', function (e) {
    var watchKeys = ['tf_token', 'authToken', 'role', 'tf_user', 'tf_role'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
          }
  });

  // ─── Init log ─────────────────────────────────────────────────────────────

  var _roleCount   = Object.keys(_resolvedPermissions).length;
  var _totalPerms  = Object.keys(PERMISSIONS).length;

  
}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Permission Engine Stabilization
//  7F.DISCOUNT.1.4 — Remove admin-only legacy hardcoding (already none found)
//  7F.DISCOUNT.1.3 — Fix CurrentStaff.getRole() missing method (current-staff
//                    only exposes get(); _getCurrentRole() was broken)
//  7F.DISCOUNT.1.6 — Session role synchronization with discount runtime
// ═══════════════════════════════════════════════════════════════════════════

(function _patchPermissionEngine() {
  'use strict';

  var PE = window.PermissionEngine;
  if (!PE) {
        return;
  }

  // ── 7F.DISCOUNT.1.3 / 7F.DISCOUNT.1.6 — Fix _getCurrentRole() ──────────
  // Current-staff.js exposes CurrentStaff.get() → { role, ... }
  // but NOT CurrentStaff.getRole(). The original _getCurrentRole() would always
  // miss CurrentStaff and fall back to getRole() (auth.js), which might not exist
  // on every page. Patch it to use CurrentStaff.get().role when available.

  PE._getCurrentRole = function () {
    // 1. CurrentStaff.get() — preferred (Phase 7F.3.3)
    if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.get === 'function') {
      var op = CurrentStaff.get();
      if (op && op.role) return op.role;
    }

    // 2. TF_ROLE_CONTEXT — fallback
    var ctx = (typeof TF_ROLE_CONTEXT !== 'undefined') ? TF_ROLE_CONTEXT : null;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      if (typeof ctx.role === 'function') return ctx.role() || '';
    }

    // 3. TFSession — session manager
    if (typeof TFSession !== 'undefined' && typeof TFSession.getRole === 'function') {
      var sr = TFSession.getRole();
      if (sr) return sr;
    }

    // 4. auth.js getRole() (legacy)
    if (typeof getRole === 'function') return getRole() || '';

    // 5. localStorage last resort — only if token present
    var token = localStorage.getItem('tf_token') || localStorage.getItem('authToken');
    if (!token) return '';
    return localStorage.getItem('role') || '';
  };

  // ── 7F.DISCOUNT.1.6 — Re-resolve permissions after session restore ───────
  window.addEventListener('tf:session:restored', function () {
    if (typeof PE._reResolve === 'function') {
      PE._reResolve();
          }
  });

  // ── 7F.DISCOUNT.1.6 — Re-resolve when discount rules are updated ─────────
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      // Settings changed — role permissions may have changed
      if (typeof PE._reResolve === 'function') PE._reResolve();
    }
  });

  
}());

/* ── permission-sync.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/permission-sync.js — TableFlow / NextGenAutomations POS
//  Phase 43.7-R2 — Permission Sync & Cache Invalidation
//
//  WHAT THIS FILE IS:
//    A lightweight background poller that detects when a manager has changed
//    role permissions in MongoDB and propagates the new config to the current
//    active session — without requiring logout or a full page reload.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a WebSocket / Socket.IO / Redis Pub-Sub implementation
//    ✗ Not an auth layer — does not validate tokens or issue new sessions
//    ✗ Does not touch billing, settlement, KOT, printing, or invoice logic
//    ✗ Does not restart or reload the page — JS-only permission update
//
//  HOW IT WORKS:
//    1. On load: reads current permissions version from the server (primes
//       the local version baseline).
//    2. Every POLL_INTERVAL_MS (45 s by default): calls the lightweight
//       GET /api/roles-permissions/version endpoint (no DB hit, in-memory).
//    3. If server version > local version: fetches full permissions and
//       calls PermissionEngine.reload() to re-apply server toggles.
//    4. Force-sync hooks: call PermissionSync.forceSync() immediately after
//       login, logout, role change, or permission save — no wait for the
//       next poll cycle.
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. api.js                      (tfApiBase, tfAuthHeaders)
//    3. permission-engine.js        (PermissionEngine.reload, applyServerToggles)
//    4. permission-sync.js          ← this file
//    5. page scripts (dashboard.js, counter.js, settings.js, …)
//
//  FORCE-SYNC INTEGRATION POINTS (call after each of these events):
//    Login completed        → PermissionSync.forceSync()
//    Logout / user-switch   → PermissionSync.stop()  [restart after re-login]
//    Role change            → PermissionSync.forceSync()
//    Permission save (PUT)  → PermissionSync.forceSync()   [settings.js _persist()]
//
//  PUBLIC API:
//    PermissionSync.start()         — begin polling (called automatically on load)
//    PermissionSync.stop()          — stop polling (call on logout)
//    PermissionSync.forceSync()     — immediate version check + refresh if needed
//    PermissionSync.localVersion()  — current client-side cached version number
//    PermissionSync.POLL_INTERVAL   — polling interval in ms (default: 45000)
//
//  FAILURE HANDLING:
//    Any network or parse error → keeps existing permissions, logs a warning,
//    retries on the next poll cycle. The POS never crashes due to sync failure.
//
//  CF-2 CLOSED.
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Configuration ────────────────────────────────────────────────────────
  var POLL_INTERVAL_MS = 45000;          // 45 seconds — safe for POS workload
  var VERSION_STORAGE_KEY = 'tf_permissions_version';

  // ─── Internal state ───────────────────────────────────────────────────────
  var _pollTimer    = null;   // setInterval handle
  var _localVersion = -1;     // -1 = not yet primed from server
  var _running      = false;
  var _inFlight     = false;  // prevent concurrent fetches

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _apiBase() {
    if (typeof global.tfApiBase === 'function') return global.tfApiBase();
    if (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1') {
      return 'http://localhost:3000';
    }
    return global.location.origin;
  }

  function _authHeaders() {
    if (typeof global.tfAuthHeaders === 'function') return global.tfAuthHeaders();
    var token = localStorage.getItem('tf_token') ||
                localStorage.getItem('authToken') ||
                localStorage.getItem('token') || '';
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  }

  function _isLoggedIn() {
    var token = localStorage.getItem('tf_token') ||
                localStorage.getItem('authToken') ||
                localStorage.getItem('token') || '';
    return !!token;
  }

  function _loadStoredVersion() {
    try {
      var v = parseInt(localStorage.getItem(VERSION_STORAGE_KEY), 10);
      return isNaN(v) ? 0 : v;
    } catch (_) { return 0; }
  }

  function _storeVersion(v) {
    try { localStorage.setItem(VERSION_STORAGE_KEY, String(v)); } catch (_) {}
    _localVersion = v;
  }

  // ─── Core: fetch server version ───────────────────────────────────────────

  /**
   * _checkVersion() → Promise<void>
   * Polls GET /api/roles-permissions/version.
   * If server version > local, triggers a full reload.
   * On any error: keeps current permissions + logs warning.
   */
  function _checkVersion() {
    if (_inFlight) return Promise.resolve();
    if (!_isLoggedIn()) return Promise.resolve();

    _inFlight = true;

    return fetch(_apiBase() + '/api/roles-permissions/version', {
      method : 'GET',
      headers: _authHeaders(),
    })
    .then(function (res) {
      if (!res.ok) {
        // 401 = logged out on another device; 503 = DB offline.
        // In both cases keep current permissions and retry next cycle.
                return;
      }
      return res.json();
    })
    .then(function (data) {
      if (!data || typeof data.version !== 'number') return;

      var serverVersion = data.version;

      // Prime local version on first successful check
      if (_localVersion === -1) {
        _localVersion = _loadStoredVersion();
      }

      if (serverVersion > _localVersion) {
                return _reloadPermissions(serverVersion);
      } else {
        // Versions match — no action needed
              }
    })
    .catch(function (err) {
          })
    .then(function () {
      _inFlight = false;
    });
  }

  // ─── Core: fetch + apply fresh permissions ────────────────────────────────

  /**
   * _reloadPermissions(newVersion) → Promise<void>
   * Fetches full permissions from /api/roles-permissions and applies them
   * to PermissionEngine. Does NOT reload the page.
   */
  function _reloadPermissions(newVersion) {
    return fetch(_apiBase() + '/api/roles-permissions', {
      method : 'GET',
      headers: _authHeaders(),
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      var rolesPermissions = data.rolesPermissions || {};

      // Apply via PermissionEngine (preferred path)
      if (global.PermissionEngine &&
          typeof global.PermissionEngine.applyServerToggles === 'function') {
        // Re-resolve hierarchy base first so removed toggles revert to defaults
        if (typeof global.PermissionEngine._reResolve === 'function') {
          global.PermissionEngine._reResolve();
        }
        global.PermissionEngine.applyServerToggles(rolesPermissions);
      } else {
              }

      // Re-run all UI enforcement guards
      _notifyGuards();

      // Persist new version
      _storeVersion(newVersion !== undefined ? newVersion : (data.version || 0));

          })
    .catch(function (err) {
          });
  }

  // ─── UI Guard notification ────────────────────────────────────────────────

  /**
   * _notifyGuards() → void
   * After permissions update, re-run any active permission guard layers
   * so the UI immediately reflects the new state (hide/show buttons etc.).
   */
  function _notifyGuards() {
    // DashboardPermissionGuard
    try {
      if (global.DashboardPermissionGuard &&
          typeof global.DashboardPermissionGuard.enforce === 'function') {
        global.DashboardPermissionGuard.enforce();
      }
    } catch (_) {}

    // SettingsPermissionGuard (if present)
    try {
      if (global.SettingsPermissionGuard &&
          typeof global.SettingsPermissionGuard.enforce === 'function') {
        global.SettingsPermissionGuard.enforce();
      }
    } catch (_) {}

    // Dispatch a DOM event so page-level code can hook in if needed
    try {
      global.dispatchEvent(new CustomEvent('tf:permissions:synced'));
    } catch (_) {}
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * start() — Begin the polling cycle.
   * Safe to call multiple times — only one interval runs at a time.
   * Called automatically at module load time (see bottom of file).
   */
  function start() {
    if (_running) return;
    _running = true;

    // Prime the local version from localStorage so the very first poll
    // has a baseline to compare against (avoids false-positive on first check).
    if (_localVersion === -1) {
      _localVersion = _loadStoredVersion();
    }

    // Initial check immediately (catches changes made while the tab was closed)
    _checkVersion();

    _pollTimer = setInterval(function () {
      _checkVersion();
    }, POLL_INTERVAL_MS);

      }

  /**
   * stop() — Stop the polling cycle.
   * Call on logout / session teardown.
   * Clears local version so the next start() re-primes cleanly.
   */
  function stop() {
    if (_pollTimer !== null) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    _running      = false;
    _inFlight     = false;
    _localVersion = -1;
      }

  /**
   * forceSync() → void
   * Immediately check the server version and reload permissions if stale.
   * Call after: login, user-switch, role-change, permission save (PUT).
   *
   * This is intentionally fire-and-forget — no return value.
   * The internal _inFlight guard prevents double-fetch if polling and
   * forceSync() fire simultaneously.
   */
  function forceSync() {
        _checkVersion();
  }

  /**
   * localVersion() → number
   * Returns the currently cached permissions version on this client.
   * Useful for debugging.
   */
  function localVersion() {
    return _localVersion;
  }

  // ─── Global exposure ──────────────────────────────────────────────────────

  global.PermissionSync = {
    start        : start,
    stop         : stop,
    forceSync    : forceSync,
    localVersion : localVersion,
    POLL_INTERVAL: POLL_INTERVAL_MS,
  };

  // ─── Auto-start on load ───────────────────────────────────────────────────
  // Start polling as soon as the DOM is ready and the user is logged in.
  // If not logged in at load time, the first poll is a no-op (guarded by
  // _isLoggedIn()) and polling will be started again by the login flow via
  // forceSync().

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (_isLoggedIn()) start();
    });
  } else {
    if (_isLoggedIn()) start();
  }

  // ─── Lifecycle event hooks ────────────────────────────────────────────────
  // React to standard TableFlow session events so permission sync mirrors
  // the session lifecycle automatically.

  // Login → start polling + immediate sync
  global.addEventListener('tf:session:restored', function () {
    if (!_running) start();
    else forceSync();
  });

  // Logout → stop polling + clear version baseline
  global.addEventListener('tf:route:logout', function () {
    stop();
  });

  // Role invalidated (PIN login, staff switch) → immediate sync
  global.addEventListener('tf:role:invalidated', function () {
    forceSync();
  });

  // Permissions saved by settings page → immediate sync on other tabs
  global.addEventListener('storage', function (e) {
    if (e.key === VERSION_STORAGE_KEY && e.newValue) {
      // Another tab persisted a newer version — check and apply
      var remoteVersion = parseInt(e.newValue, 10);
      if (!isNaN(remoteVersion) && remoteVersion > _localVersion) {
                _reloadPermissions(remoteVersion);
      }
    }
  });

  
}(window));


/* ── ui-visibility.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/ui-visibility.js — NextGenAutomations POS
//  Phase 7F.3.2.4 — Role-Based UI Visibility Engine
//  Phase 7F.3.2.5 — Hierarchy sourced from RolePriority
//  Phase 7F.4.5   — Permission-Driven Runtime Feature Visibility
//
//  WHAT THIS FILE IS:
//    A soft UI visibility layer. Controls which interface sections, buttons,
//    and panels are shown, hidden, or disabled based on the active staff role.
//    Phase 7F.4.5 upgrades: when PermissionEngine is linked, visibility checks
//    delegate to PermissionEngine.canRole() for consistency with enforcement.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a security layer
//    ✗ Not a permission enforcement system
//    ✗ Does not block API calls or backend actions
//    ✗ Does not modify auth or login flow
//    A hidden button is NOT security. Real enforcement is in PermissionEngine.
//
//  LOAD ORDER (Phase 7F.4):
//    1. permissions.js     (TF_PERMISSIONS — optional but recommended)
//    2. role-registry.js   (role metadata, icons, colors)
//    3. role-priority.js   (hierarchy comparisons — RolePriority)
//    4. permission-engine.js (PermissionEngine — setPermissionEngine links them)
//    5. ui-visibility.js   ← this file
//    6. settings.js / counter.js / etc.
//
//  HOW IT WORKS (7F.4.5 upgraded):
//    1. FEATURE_MAP defines which roles OR permission keys can see each feature.
//    2. When PermissionEngine is linked (via setPermissionEngine):
//       → UIVisibility.can(roleId, feature) delegates to PermissionEngine.canRole()
//         using the feature's permissionKey (if defined).
//    3. When PermissionEngine is absent: falls back to hierarchy-based check.
//    4. UIVisibility.applyToPage(roleId) scans DOM for [data-feature] attrs.
//
//  DATA ATTRIBUTES (HTML):
//    data-feature="settlement"       → element hidden if role can't see it
//    data-feature-mode="disable"     → element disabled instead of hidden
//    data-feature-mode="collapse"    → element collapses (height:0, overflow:hidden)
//    data-feature-min-hierarchy="90" → shorthand: visible only if hierarchy ≥ N
//    data-permission="settle_payment"→ 7F.4.5: direct permission key override
//
//  PUBLIC API:
//    UIVisibility.can(roleId, feature)       → boolean
//    UIVisibility.canPermission(roleId, perm) → boolean  (7F.4.5 — direct perm check)
//    UIVisibility.setRole(roleId)            → applies visibility to current page
//    UIVisibility.applyToPage(roleId)        → scan DOM and apply
//    UIVisibility.applyToElement(el, roleId) → apply to a single element subtree
//    UIVisibility.getRoleId()                → currently active role id
//    UIVisibility.getFeatures()              → copy of FEATURE_MAP
//    UIVisibility.MODES                      → { HIDE, DISABLE, COLLAPSE }
//    UIVisibility.setPermissionEngine(engine)→ link PermissionEngine (7F.4.5)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Visibility Modes ─────────────────────────────────────────────────────
  var MODES = {
    HIDE    : 'hide',      // display:none  (default)
    DISABLE : 'disable',   // disabled attr + aria-disabled + opacity
    COLLAPSE: 'collapse'   // height:0 + overflow:hidden + pointer-events:none
  };

  // ─── Hierarchy Fallback ───────────────────────────────────────────────────
  // Used only if RoleRegistry is not loaded on the page.
  var HIERARCHY_FALLBACK = {
    admin  : 100,
    manager:  90,
    cashier:  70,
    kitchen:  50,
    waiter :  40
  };

  // ─── 7F.4.5 — Feature Map (with permission key links) ────────────────────
  //
  // Each key is a feature ID used in data-feature="…" HTML attributes.
  // Value has:
  //   roles         : array of role IDs that CAN see this feature (hierarchy-based)
  //   permissionKey : canonical TF_PERMISSIONS key for PermissionEngine delegation
  //   description   : documentation
  //
  // When PermissionEngine is linked, the permissionKey is used for the check.
  // When absent, the roles array + hierarchy comparison is used (fallback).
  //
  // Hierarchy inheritance: if a role with hierarchy 90 (manager) is listed,
  // all roles with hierarchy > 90 (admin) also see it automatically.
  //
  // ─── Current Feature Registry (7F.4.5 upgraded) ──────────────────────────
  var FEATURE_MAP = {

    // ── System / Settings ──────────────────────────────────────────────────
    settings        : { roles: ['admin', 'manager'],            permissionKey: 'access_settings',     description: 'Access to Settings page'             },
    settingsStaff   : { roles: ['admin'],                       permissionKey: 'manage_staff',         description: 'Staff management section'            },
    settingsBilling : { roles: ['admin', 'manager'],            permissionKey: 'manage_settings',      description: 'Billing settings section'            },
    settingsBranding: { roles: ['admin'],                       permissionKey: 'manage_settings',      description: 'Branding / logo section'             },
    settingsTables  : { roles: ['admin', 'manager'],            permissionKey: 'manage_tables',        description: 'Table configuration section'         },

    // ── Reports / Dashboard ────────────────────────────────────────────────
    reports         : { roles: ['admin', 'manager'],            permissionKey: 'view_reports',         description: 'View reports and analytics'          },
    intelligence    : { roles: ['admin'],                       permissionKey: 'view_intelligence',    description: 'Intelligence analytics panel'        },
    dailySummary    : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'view_reports',         description: 'Daily sales summary'                 },

    // ── Settlement / Billing ───────────────────────────────────────────────
    settlement      : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'settle_payment',       description: 'Settle and close bills'              },
    discount        : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'apply_discount',       description: 'Apply discounts to orders'           },
    discountOverride: { roles: ['admin', 'manager'],            permissionKey: 'high_discount_override',description: 'Override discount limits (PIN gate)' },
    refund          : { roles: ['admin', 'manager'],            permissionKey: 'refund',               description: 'Issue refunds'                       },
    voidOrder       : { roles: ['admin', 'manager'],            permissionKey: 'void_bill',            description: 'Void/cancel orders'                  },
    reopenBill      : { roles: ['admin', 'manager'],            permissionKey: 'reopen_bill',          description: 'Reopen a settled bill'               },
    printBill       : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'print_bill',           description: 'Print bill / receipt'                },

    // ── Table Management ───────────────────────────────────────────────────
    tableManage     : { roles: ['admin', 'manager'],            permissionKey: 'manage_tables',        description: 'Add/edit/delete tables'              },
    tableTransfer   : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'transfer_table',       description: 'Transfer orders between tables'      },
    tableMerge      : { roles: ['admin', 'manager'],            permissionKey: 'merge_table',          description: 'Merge tables'                        },
    tableView       : { roles: ['admin', 'manager', 'cashier', 'waiter', 'kitchen'], permissionKey: 'table_access', description: 'View table layout' },

    // ── Kitchen ────────────────────────────────────────────────────────────
    kitchenPanel    : { roles: ['admin', 'manager', 'kitchen'], permissionKey: 'kitchen_actions',      description: 'Kitchen display system (KDS)'        },
    kotActions      : { roles: ['admin', 'manager', 'kitchen', 'cashier', 'waiter'], permissionKey: 'print_kot', description: 'Send/view KOTs' },

    // ── Counter / Orders ───────────────────────────────────────────────────
    counterOrder    : { roles: ['admin', 'manager', 'cashier', 'waiter'], permissionKey: 'place_orders', description: 'Place and manage orders' },
    editOrder       : { roles: ['admin', 'manager', 'cashier'], permissionKey: 'edit_order',           description: 'Edit items in placed orders'         },
    deleteOrderItem : { roles: ['admin', 'manager'],            permissionKey: 'delete_order_item',    description: 'Delete items from placed orders'     },
    cancelOrder     : { roles: ['admin', 'manager'],            permissionKey: 'cancel_order',         description: 'Cancel an entire order'              },

    // ── Staff ──────────────────────────────────────────────────────────────
    staffManage     : { roles: ['admin'],                       permissionKey: 'manage_staff',         description: 'Add/edit/delete staff members'       },
    staffView       : { roles: ['admin', 'manager'],            permissionKey: 'manage_staff',         description: 'View staff list'                     },

    // ── Menu ───────────────────────────────────────────────────────────────
    menuManage      : { roles: ['admin', 'manager'],            permissionKey: 'manage_menu',          description: 'Add/edit/delete menu items'           },
  };

  // ─── Internal State ───────────────────────────────────────────────────────
  var _currentRoleId = '';

  // ─── Hierarchy resolution ─────────────────────────────────────────────────
  // Priority: RolePriority (Phase 7F.3.2.5) → RoleRegistry → fallback map.
  function _getHierarchy(roleId) {
    if (typeof RolePriority !== 'undefined') {
      return RolePriority.getPriority(roleId);
    }
    if (typeof RoleRegistry !== 'undefined') {
      return RoleRegistry.getRoleHierarchy(roleId);
    }
    return HIERARCHY_FALLBACK[roleId] || 0;
  }

  // ─── Core visibility check ────────────────────────────────────────────────

  /**
   * can(roleId, feature) → boolean
   *
   * 7F.4.5 — When PermissionEngine is linked AND the feature has a permissionKey,
   * delegates to PermissionEngine.canRole(roleId, permissionKey) for a consistent
   * single source of truth.
   *
   * Falls back to hierarchy-based check when PermissionEngine is absent.
   *
   * Unknown feature → false (safe default: hide unknown features).
   * Unknown role    → false (minimal visibility for unknown roles).
   * Empty roleId    → false.
   *
   * @param {string} roleId
   * @param {string} feature
   * @returns {boolean}
   */
  function can(roleId, feature) {
    if (!roleId || !feature) return false;

    var def = FEATURE_MAP[feature];
    if (!def) {
            return false;
    }

    // 7F.4.5 — Delegate to PermissionEngine when linked and permissionKey exists
    if (_permissionEngine && def.permissionKey) {
      var result = _permissionEngine.canRole(roleId, def.permissionKey);
            return result;
    }

    // Fallback: hierarchy-based check using roles array
    var roleHierarchy = _getHierarchy(roleId);

    // Find the minimum hierarchy required to access this feature
    // (= the lowest hierarchy among the listed allowed roles)
    var minRequired = Infinity;
    var allowedRoles = def.roles || [];
    for (var i = 0; i < allowedRoles.length; i++) {
      var h = _getHierarchy(allowedRoles[i]);
      if (h < minRequired) minRequired = h;
    }

    var result = roleHierarchy >= minRequired;

    
    return result;
  }

  /**
   * canPermission(roleId, permissionKey) → boolean
   * 7F.4.5 — Direct permission check bypassing the feature map.
   * Use when you have a TF_PERMISSIONS key and want visibility gating.
   *
   * @param {string} roleId
   * @param {string} permissionKey
   * @returns {boolean}
   */
  function canPermission(roleId, permissionKey) {
    if (!roleId || !permissionKey) return false;
    if (_permissionEngine) {
      return _permissionEngine.canRole(roleId, permissionKey);
    }
    // No engine: unknown — default visible for safe degradation
        return false;
  }

  // ─── Apply visibility to a single element ─────────────────────────────────

  /**
   * applyToElement(el, roleId)
   * Reads data-feature, data-permission, and data-feature-mode from el.
   * Applies visibility based on feature map or direct permission key.
   *
   * 7F.4.5 — data-permission="settle_payment" takes priority over data-feature.
   *
   * @param {Element} el
   * @param {string}  roleId
   */
  function applyToElement(el, roleId) {
    var directPerm = el.getAttribute('data-permission');  // 7F.4.5
    var feature    = el.getAttribute('data-feature');
    var minH       = el.getAttribute('data-feature-min-hierarchy');
    var mode       = (el.getAttribute('data-feature-mode') || MODES.HIDE).toLowerCase();

    var visible = true;

    if (directPerm) {
      // 7F.4.5 — Direct permission key: delegate to PermissionEngine
      visible = canPermission(roleId, directPerm);
    } else if (feature) {
      visible = can(roleId, feature);
    } else if (minH !== null) {
      visible = _getHierarchy(roleId) >= parseInt(minH, 10);
    }

    _applyMode(el, visible, mode);
  }

  function _applyMode(el, visible, mode) {
    if (visible) {
      // Restore visibility
      el.removeAttribute('data-uv-hidden');
      if (mode === MODES.DISABLE) {
        el.removeAttribute('disabled');
        el.removeAttribute('aria-disabled');
        el.style.opacity  = '';
        el.style.cursor   = '';
        el.style.pointerEvents = '';
      } else if (mode === MODES.COLLAPSE) {
        el.style.maxHeight     = '';
        el.style.overflow      = '';
        el.style.pointerEvents = '';
        el.style.opacity       = '';
      } else {
        // HIDE
        el.style.display = '';
      }
          } else {
      // Apply hidden state
      el.setAttribute('data-uv-hidden', '1');
      if (mode === MODES.DISABLE) {
        el.setAttribute('disabled', '');
        el.setAttribute('aria-disabled', 'true');
        el.style.opacity       = '0.35';
        el.style.cursor        = 'not-allowed';
        el.style.pointerEvents = 'none';
      } else if (mode === MODES.COLLAPSE) {
        el.style.maxHeight     = '0';
        el.style.overflow      = 'hidden';
        el.style.pointerEvents = 'none';
        el.style.opacity       = '0';
      } else {
        // HIDE (default)
        el.style.display = 'none';
      }
          }
  }

  // ─── Apply visibility to the whole page ───────────────────────────────────

  /**
   * applyToPage(roleId)
   * Scans the DOM for all [data-feature] and [data-feature-min-hierarchy]
   * elements and applies visibility. Safe to call multiple times.
   *
   * @param {string} roleId
   */
  function applyToPage(roleId) {
    if (!roleId) {
            return;
    }

    
    var elements = document.querySelectorAll('[data-feature], [data-feature-min-hierarchy]');
    
    for (var i = 0; i < elements.length; i++) {
      applyToElement(elements[i], roleId);
    }
  }

  // ─── Set active role + apply ───────────────────────────────────────────────

  /**
   * setRole(roleId)
   * Update the active role and immediately re-apply visibility to the page.
   * Use this for live role switching.
   *
   * @param {string} roleId
   */
  function setRole(roleId) {
    _currentRoleId = roleId || '';
    applyToPage(_currentRoleId);
  }

  /** Returns the currently active role ID. */
  function getRoleId() {
    return _currentRoleId;
  }

  /** Returns a shallow copy of the FEATURE_MAP for inspection/debugging. */
  function getFeatures() {
    var copy = {};
    for (var k in FEATURE_MAP) {
      if (Object.prototype.hasOwnProperty.call(FEATURE_MAP, k)) {
        copy[k] = {
          roles      : FEATURE_MAP[k].roles.slice(),
          description: FEATURE_MAP[k].description
        };
      }
    }
    return copy;
  }

  // ─── 7F.1D.3 — Permission Engine integration ─────────────────────────────
  //
  // PermissionEngine calls this after load so UIVisibility can delegate
  // enforcement decisions to the engine without coupling the two modules.

  var _permissionEngine = null;

  function setPermissionEngine(engine) {
    _permissionEngine = engine;
        // Re-apply with fresh permission context if a role is already set
    if (_currentRoleId) applyToPage(_currentRoleId);
  }

  // ─── 7F.1D.2 — Route-Guard reapply hook ──────────────────────────────────
  //
  // When RuntimeRouteGuard updates the active role or the session changes,
  // UIVisibility re-scans the page automatically.

  global.addEventListener('tf:role:invalidated', function () {
    var newRole = (typeof getRole === 'function')
      ? (getRole() || '').toLowerCase().trim()
      : localStorage.getItem('role') || '';
    if (newRole && newRole !== _currentRoleId) {
            setRole(newRole);
    }
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.UIVisibility = {
    // Core check
    can               : can,
    // 7F.4.5 — Direct permission key check
    canPermission     : canPermission,
    // Apply to DOM
    setRole           : setRole,
    applyToPage       : applyToPage,
    applyToElement    : applyToElement,
    // Introspection
    getRoleId         : getRoleId,
    getFeatures       : getFeatures,
    // 7F.4.5 — PermissionEngine integration
    setPermissionEngine: setPermissionEngine,
    // Constants
    MODES             : MODES
  };

  
}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — UIVisibility Discount Settings Runtime Sync
//  7F.DISCOUNT.1.2 — Settings must immediately affect runtime UI:
//    • "Enable Discounts" OFF → discount button hidden + shortcut disabled
//    • "Bill-Level Discount" OFF → bill discount hidden
//    • role permission OFF → discount UI hidden for that role
// ═══════════════════════════════════════════════════════════════════════════

(function _patchUIVisibility() {
  'use strict';

  var UV = window.UIVisibility;
  if (!UV) {
        return;
  }

  // ── 7F.DISCOUNT.1.2 — Wrap can() to layer settings runtime config ─────────
  var _originalCan = UV.can;
  UV.can = function (roleId, feature) {
    var baseResult = _originalCan.call(UV, roleId, feature);
    if (!baseResult) return false; // already denied by role

    // Apply settings runtime gates for discount features
    var rt = window._DP_RUNTIME_CONFIG || {};

    if (feature === 'discount' || feature === 'discountOverride') {
      if (rt.systemEnabled === false) return false;
    }
    if (feature === 'discount') {
      // Hide if both item and bill discounts are off
      if (rt.allowItemDiscount === false && rt.allowBillDiscount === false) return false;
    }

    return true;
  };

  // ── 7F.DISCOUNT.1.2 — Re-apply page visibility on settings change ─────────
  function _reApplyAfterSettingsChange() {
    var role = UV.getRoleId();
    if (role) {
      setTimeout(function () { UV.applyToPage(role); }, 50); // let reload() finish first
    }
  }

  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      _reApplyAfterSettingsChange();
    }
  });

  if (typeof eventBus !== 'undefined' && typeof eventBus.on === 'function') {
    eventBus.on('DISCOUNT_RULES_UPDATED', _reApplyAfterSettingsChange);
  }

  
}());

/* ── runtime-role-context.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/runtime-role-context.js — TableFlow / NextGenAutomations POS
//  Phase 7F.1B.5 — Runtime Role Context
//
//  WHAT THIS FILE IS:
//    A thin accessor module. Provides TF_ROLE_CONTEXT to any runtime page
//    (table, counter, kitchen, services) without requiring a full auth.js import.
//
//    When auth.js is loaded on the same page, this file simply re-exports the
//    already-created window.TF_ROLE_CONTEXT.  When auth.js is absent (e.g.
//    lightweight embedded pages), it builds a minimal read-only context from
//    localStorage so the runtime still works.
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an auth layer  ✗ Does not perform logins  ✗ Does not modify sessions
//
//  LOAD ORDER:
//    1. auth.js           ← creates window.TF_ROLE_CONTEXT (preferred)
//    2. runtime-role-context.js  ← this file (ensures TF_ROLE_CONTEXT exists)
//    3. counter.js / table.js / kitchen.js / etc.
//
//  USAGE IN RUNTIME MODULES:
//    // Replace ALL hardcoded role checks with:
//    const ctx = window.TF_ROLE_CONTEXT;
//
//    if (ctx.can('settlement'))     { renderSettleButton(); }
//    if (ctx.can('discount'))       { renderDiscountSection(); }
//    if (ctx.can('viewKitchen'))    { initKDS(); }
//    if (ctx.can('placeOrders'))    { enableOrderFlow(); }
//    if (ctx.can('manageStaff'))    { showStaffTab(); }
//
//    console.log(ctx.role());          // 'cashier'
//    console.log(ctx.label());         // 'Cashier'
//    console.log(ctx.runtimeTarget()); // 'counter'
//    console.log(ctx.hierarchy());     // 70
//
//  ADDING FUTURE ROLES:
//    Edit auth.js → TF_ROLE_METADATA only. This file needs no changes.
//
//  PUBLIC API (same as window.TF_ROLE_CONTEXT from auth.js):
//    TF_ROLE_CONTEXT.role()            → string  'cashier' | 'waiter' | …
//    TF_ROLE_CONTEXT.label()           → string  'Cashier'
//    TF_ROLE_CONTEXT.runtimeTarget()   → string  'counter' | 'table' | 'kitchen' | …
//    TF_ROLE_CONTEXT.can(permission)   → boolean
//    TF_ROLE_CONTEXT.permissions()     → object  { settlement: true, … }
//    TF_ROLE_CONTEXT.hierarchy()       → number  70
//    TF_ROLE_CONTEXT.isLoggedIn()      → boolean
//    TF_ROLE_CONTEXT.restaurantId()    → string
//    TF_ROLE_CONTEXT.sessionId()       → string
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // If auth.js already created TF_ROLE_CONTEXT, nothing to do.
  if (global.TF_ROLE_CONTEXT) {
        return;
  }

  // ─── Minimal fallback hierarchy ───────────────────────────────────────────
  var _HIERARCHY = {
    superadmin:     200,
    // ── 7F.3.1 — owner added to fallback hierarchy ────────────────────────
    owner:          100,
    platform_admin: 150,  // 7F.1G.2 — SaaS administrator (platform scope only)
    platform_staff: 120,  // 7F.1G.2 — SaaS support (platform scope only)
    admin:          100,
    restaurant:     100,
    manager:         90,
    cashier:         70,
    kitchen:         50,
    waiter:          40,
    staff:           40,
  };

  // ─── Minimal fallback metadata ────────────────────────────────────────────
  // Used only when auth.js is not on the page. Mirrors TF_ROLE_METADATA in auth.js.
  var _METADATA = {
    superadmin    : { label: 'Super Admin',       runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true, managePlatform:true, viewPlatform:true  } },
    // 7F.1G.2 — Platform runtime roles: always land on superadmin panel, no POS permissions
    platform_admin: { label: 'Platform Admin',    runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false, refund:false, voidOrder:false, placeOrders:false, viewKitchen:false, manageMenu:false, viewIntelligence:false, managePlatform:true, viewPlatform:true  } },
    platform_staff: { label: 'Platform Staff',    runtimeTarget: 'superadmin', permissions: { viewReports:true,  manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false, refund:false, voidOrder:false, placeOrders:false, viewKitchen:false, manageMenu:false, viewIntelligence:false, managePlatform:false, viewPlatform:true  } },
    owner          : { label: 'Owner',            runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    admin          : { label: 'Admin',             runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    restaurant     : { label: 'Restaurant Owner',  runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:true,  manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:true  } },
    manager        : { label: 'Manager',           runtimeTarget: 'services',   permissions: { viewReports:true,  manageStaff:false, manageSettings:true,  settlement:true,  discount:true,  discountOverride:true, refund:true, voidOrder:true, placeOrders:true, viewKitchen:true, manageMenu:true, viewIntelligence:false } },
    cashier        : { label: 'Cashier',           runtimeTarget: 'counter',    permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:true,  discount:true,  discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
    kitchen        : { label: 'Kitchen',           runtimeTarget: 'kitchen',    permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:false,viewKitchen:true, manageMenu:false,viewIntelligence:false } },
    waiter         : { label: 'Waiter',            runtimeTarget: 'table',      permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
    staff          : { label: 'Staff',             runtimeTarget: 'table',      permissions: { viewReports:false, manageStaff:false, manageSettings:false, settlement:false, discount:false, discountOverride:false,refund:false,voidOrder:false,placeOrders:true, viewKitchen:false,manageMenu:false,viewIntelligence:false } },
  };

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function _norm(r) { return String(r || '').toLowerCase().trim(); }

  function _getRole() {
    var raw = localStorage.getItem('role') || '';
    if (!raw) {
      try {
        var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
        raw = (u && u.role) || '';
      } catch (_) {}
    }
    return _norm(raw);
  }

  function _getPerms(roleId) {
    // Try cached permissions first (written by auth.js saveSession)
    try {
      var cached = localStorage.getItem('tf_permissions');
      if (cached) return JSON.parse(cached);
    } catch (_) {}
    var meta = _METADATA[roleId] || _METADATA['staff'] || {};
    return meta.permissions || {};
  }

  function _getMeta(roleId) {
    return _METADATA[_norm(roleId || _getRole())] || null;
  }

  // ─── Build minimal fallback context ───────────────────────────────────────
  var _ctx = {
    role: function () { return _getRole(); },

    label: function () {
      var m = _getMeta();
      return (m && m.label) || _getRole();
    },

    runtimeTarget: function () {
      var m = _getMeta();
      return (m && m.runtimeTarget) || 'services';
    },

    can: function (permission) {
      return _getPerms(_getRole())[permission] === true;
    },

    permissions: function () {
      return _getPerms(_getRole());
    },

    hierarchy: function () {
      return _HIERARCHY[_getRole()] || 0;
    },

    isLoggedIn: function () {
      return !!(localStorage.getItem('tf_token') || localStorage.getItem('authToken'));
    },

    restaurantId: function () {
      try {
        var cached = localStorage.getItem('tf_restaurant_id');
        if (cached) return cached;
        var u = JSON.parse(localStorage.getItem('tf_user') || 'null');
        return (u && (u.restaurant_id || u.restaurantId)) || '';
      } catch (_) { return ''; }
    },

    // 7F.1C.3 — restaurant name for fallback context
    restaurantName: function () {
      return localStorage.getItem('tf_restaurant_name') || '';
    },

    // 7F.1C.3 — full restaurant context object
    restaurantContext: function () {
      try {
        var raw = localStorage.getItem('tf_restaurant_ctx');
        if (raw) return JSON.parse(raw);
      } catch (_) {}
      var id   = this.restaurantId();
      var name = this.restaurantName();
      return id ? { id: id, name: name } : null;
    },

    // 7F.1C.4 — runtime restaurant scope validation (fallback)
    validateScope: function (restaurantId) {
      if (!restaurantId) return false;
      var role = _getRole();
      if (role === 'superadmin') return true;
      return this.restaurantId() === restaurantId;
    },

    sessionId: function () {
      return localStorage.getItem('tf_session_id') || '';
    },

    // 7F.1G.1 — Runtime scope accessor (fallback: derive from role)
    runtimeScope: function () {
      const stored = localStorage.getItem('tf_runtime_scope');
      if (stored === 'platform' || stored === 'restaurant') return stored;
      // Derive from role when not stored
      const PLATFORM = new Set(['superadmin', 'platform_admin', 'platform_staff']);
      return PLATFORM.has(_getRole()) ? 'platform' : 'restaurant';
    },

    // 7F.1G.2/7F.1G.3 — Scope predicates
    isPlatform: function () { return this.runtimeScope() === 'platform'; },
    isRestaurant: function () { return this.runtimeScope() === 'restaurant'; },

    /** 7F.1B.8 — stale-state invalidation hook */
    _invalidate: function () {
            if (typeof global.dispatchEvent === 'function') {
        global.dispatchEvent(new CustomEvent('tf:role:invalidated'));
        global.dispatchEvent(new CustomEvent('tf:route:logout'));
      }
    },
  };

  global.TF_ROLE_CONTEXT  = _ctx;
  global._TF_ROLE_CONTEXT = _ctx;

  
}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — RuntimeRoleContext Discount Runtime Sync
//  7F.DISCOUNT.1.6 — When fallback context is used, ensure discount runtime
//                    is synchronized with the resolved role.
// ═══════════════════════════════════════════════════════════════════════════

(function _patchRuntimeRoleContext() {
  'use strict';

  // Only applies if this file built the fallback TF_ROLE_CONTEXT
  // (i.e., auth.js was not present). If auth.js built it, no patch needed.
  var ctx = window.TF_ROLE_CONTEXT;
  if (!ctx) return;

  // Wrap _invalidate to also sync discount runtime
  var _origInvalidate = ctx._invalidate;
  ctx._invalidate = function () {
    _origInvalidate && _origInvalidate.call(ctx);
    setTimeout(function () {
      if (typeof CurrentStaff !== 'undefined' && typeof CurrentStaff.resolve === 'function') {
        CurrentStaff.resolve(true);
      }
      if (typeof DiscountPermissions !== 'undefined' && typeof DiscountPermissions.reload === 'function') {
        DiscountPermissions.reload();
      }
    }, 0);
  };

  
}());

/* ── runtime-route-guard.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/runtime-route-guard.js — TableFlow / NextGenAutomations POS
//  Phase 7F.1D — Role-Based Runtime Routing
//
//  RESPONSIBILITIES:
//    7F.1D.1 — Runtime Route Protection
//    7F.1D.2 — Dynamic Role-Based Navigation
//    7F.1D.3 — Role-Aware Module Visibility
//    7F.1D.4 — Restaurant-Scoped Runtime Routing
//    7F.1D.5 — Default Runtime Landing Pages
//    7F.1D.6 — Runtime Permission Validation
//    7F.1D.7 — Existing Runtime Compatibility
//    7F.1D.8 — Routing Stability Pass
//
//  LOAD ORDER:
//    1. auth.js                  (TF_AUTH, TF_ROLE_CONTEXT, redirectByRole)
//    2. session-manager.js       (TFSession, validateToken)
//    3. runtime-role-context.js  (TF_ROLE_CONTEXT fallback)
//    4. role-registry.js         (RoleRegistry)
//    5. role-priority.js         (RolePriority)
//    6. permission-engine.js     (PermissionEngine)
//    7. ui-visibility.js         (UIVisibility)
//    8. runtime-route-guard.js   ← this file
//    9. page scripts (counter.js, table.js, kitchen.js, services.js, …)
//
//  USAGE ON EVERY RUNTIME PAGE:
//
//    // At the top of counter.js / table.js / kitchen.js / services.js:
//    document.addEventListener('DOMContentLoaded', function () {
//      RuntimeRouteGuard.protect({
//        page: 'counter',           // current page identifier
//        requiredPermission: null,  // optional: gate on a specific permission
//      });
//    });
//
//    // On settings pages:
//    RuntimeRouteGuard.protect({ page: 'settings', requiredPermission: 'manageSettings' });
//
//    // On intelligence/analytics pages:
//    RuntimeRouteGuard.protect({ page: 'intelligence', requiredPermission: 'viewIntelligence' });
//
//  PAGE IDENTIFIERS (used as the `page` option):
//    'counter'      → cashier, admin, manager
//    'table'        → waiter, admin, manager
//    'kitchen'      → kitchen, admin, manager
//    'services'     → admin, manager (services / dashboard launcher)
//    'settings'     → admin, manager  (requires manageSettings)
//    'intelligence' → admin           (requires viewIntelligence)
//    'superadmin'   → superadmin only
//
//  PUBLIC API:
//    RuntimeRouteGuard.protect(opts)            → void  (call on DOMContentLoaded)
//    RuntimeRouteGuard.canAccess(page, role)    → boolean
//    RuntimeRouteGuard.guardNav()               → void  (apply to navbar links)
//    RuntimeRouteGuard.validateScope()          → boolean (restaurant scope check)
//    RuntimeRouteGuard.redirectHome()           → void  (send to role's default page)
//    RuntimeRouteGuard.onDenied(fn)             → void  (register denial callback)
//    RuntimeRouteGuard.PAGE_ROLES               → role map for each page
//    RuntimeRouteGuard.NAV_ITEMS                → nav config array
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── 7F.1D.1 — Page → Allowed Roles Map ──────────────────────────────────
  //
  // Defines which roles are permitted to access each runtime page.
  // Hierarchy inheritance applies: roles with higher hierarchy than the
  // minimum listed role also gain access automatically.
  //
  // To add a new page or adjust access: modify this map only.
  // No other code needs to change.

  var PAGE_ROLES = {
    // Role-specific runtimes
    // FIX 7F.1D.FIX1 — cashier added to table (cashier needs table access for dine-in orders)
    // FIX 7F.1D.FIX2 — owner + restaurant added to counter/table/kitchen (full operational access)
    counter     : ['cashier', 'admin', 'manager', 'owner', 'restaurant'],
    table       : ['waiter',  'cashier', 'admin', 'manager', 'owner', 'restaurant'],
    kitchen     : ['kitchen', 'admin', 'manager', 'owner', 'restaurant'],

    // Admin / manager operational hub
    // FIX 7F.1D.FIX3 — 'dashboard' alias added (dashboard.html calls protect({page:'dashboard'}))
    // owner added for full access parity with admin/restaurant
    services    : ['admin', 'manager', 'restaurant', 'cashier', 'owner'],
    dashboard   : ['admin', 'manager', 'restaurant', 'cashier', 'owner'],

    // Protected config / analytics sections
    settings    : ['admin', 'manager', 'restaurant', 'owner'],
    intelligence: ['admin', 'restaurant', 'owner'],
    billing     : ['admin', 'manager', 'restaurant', 'owner'],
    settlement  : ['admin', 'manager', 'cashier', 'restaurant', 'owner'],
    reports     : ['admin', 'manager', 'restaurant', 'owner'],

    // Platform runtime — superadmin panel (7F.1G.2)
    // platform_admin and platform_staff also land here.
    superadmin  : ['superadmin', 'platform_admin', 'platform_staff'],
  };

  // ─── 7F.1D.2 — Navigation Item Config (7F.4.3 upgraded) ─────────────────
  //
  // Drives the dynamic navbar/sidebar. Each item declares:
  //   id         : matches data-nav-item="…" on anchor/button elements
  //   page       : key in PAGE_ROLES (used for canAccess check)
  //   permission : TF_PERMISSIONS key — checked via PermissionEngine.can() (7F.4.3)
  //                Accepts both canonical (view_intelligence) and legacy (viewIntelligence) keys.
  //   href       : destination URL (relative to frontend root)
  //   label      : display label

  var NAV_ITEMS = [
    { id: 'nav-services',     page: 'services',     permission: null,               href: '../services/services.html',         label: 'Dashboard'      },
    { id: 'nav-table',        page: 'table',         permission: null,               href: '../table/table.html',               label: 'Tables'         },
    { id: 'nav-counter',      page: 'counter',       permission: null,               href: '../counter/counter.html',           label: 'Counter'        },
    { id: 'nav-kitchen',      page: 'kitchen',       permission: 'kitchen_actions',  href: '../kitchen/kitchen.html',           label: 'Kitchen'        },
    { id: 'nav-reports',      page: 'reports',       permission: 'view_reports',     href: '../reports/reports.html',           label: 'Reports'        },
    { id: 'nav-intelligence', page: 'intelligence',  permission: 'view_intelligence',href: '../intelligence/intelligence.html', label: 'Intelligence'   },
    { id: 'nav-settings',     page: 'settings',      permission: 'access_settings',  href: '../settings/settings.html',         label: 'Settings'       },
    { id: 'nav-billing',      page: 'billing',       permission: 'settle_payment',   href: '../billing/billing.html',           label: 'Billing'        },
  ];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _ctx() {
    return global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT || null;
  }

  function _role() {
    var ctx = _ctx();
    if (ctx && typeof ctx.role === 'function') return ctx.role() || '';
    if (typeof getRole === 'function') return (getRole() || '').toLowerCase().trim();
    return (localStorage.getItem('role') || '').toLowerCase().trim();
  }

  function _can(permission) {
    if (!permission) return true;
    // 7F.4.3 — Prefer PermissionEngine for permission checks (single source of truth)
    // Bridge auth.js legacy keys via PermissionRegistry if needed
    if (typeof PermissionEngine !== 'undefined') {
      return PermissionEngine.can(permission);
    }
    var ctx = _ctx();
    if (ctx && typeof ctx.can === 'function') return ctx.can(permission);
    if (typeof TF_AUTH !== 'undefined') return TF_AUTH.can(permission);
    return false;
  }

  function _hierarchy(role) {
    if (typeof RolePriority !== 'undefined') return RolePriority.getPriority(role);
    if (typeof RoleRegistry !== 'undefined') return RoleRegistry.getRoleHierarchy(role);
    var fb = { superadmin:200, admin:100, restaurant:100, manager:90, cashier:70, kitchen:50, waiter:40, staff:40 };
    return fb[role] || 0;
  }

  function _isLoggedIn() {
    var ctx = _ctx();
    if (ctx && typeof ctx.isLoggedIn === 'function') return ctx.isLoggedIn();
    return !!(localStorage.getItem('tf_token') || localStorage.getItem('authToken'));
  }

  function _restaurantId() {
    var ctx = _ctx();
    if (ctx && typeof ctx.restaurantId === 'function') return ctx.restaurantId();
    return localStorage.getItem('tf_restaurant_id') || '';
  }

  // ─── Custom denial callback (optional) ────────────────────────────────────
  var _deniedCallback = null;

  function onDenied(fn) {
    if (typeof fn === 'function') _deniedCallback = fn;
  }

  function _fireDenied(reason, page) {
        if (typeof _deniedCallback === 'function') {
      _deniedCallback({ reason: reason, page: page, role: _role() });
    }
  }

  // ─── 7F.1D.6 — Permission + session validation ───────────────────────────

  /**
   * validateScope()
   * 7F.1D.4 — Confirm the current session's restaurantId is valid and bound.
   * Returns true for superadmin (cross-restaurant access allowed).
   * @returns {boolean}
   */
  function validateScope() {
    var role = _role();
    // 7F.1G.2 — all platform roles (superadmin, platform_admin, platform_staff)
    // are not scoped to any restaurant — they have cross-account access.
    var _isScopeFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    if (role === 'superadmin') return true;
    if (_isScopeFn && _isScopeFn(role)) return true; // any platform role bypasses restaurant scope
    var rid = _restaurantId();
    if (!rid) {
            return false;
    }
    if (typeof validateRestaurantScope === 'function') {
      return validateRestaurantScope(rid);
    }
    if (typeof TF_AUTH !== 'undefined' && typeof TF_AUTH.validateScope === 'function') {
      return TF_AUTH.validateScope(rid);
    }
    return true; // already checked rid is present
  }

  // ─── 7F.1D.1 / 7F.1D.5 — canAccess ──────────────────────────────────────

  /**
   * canAccess(page, role)
   * Returns true if the given role is allowed to load the given page.
   * Uses hierarchy inheritance — roles above the minimum listed role also pass.
   *
   * @param {string} page  — key from PAGE_ROLES
   * @param {string} [role] — defaults to current session role
   * @returns {boolean}
   */
  function canAccess(page, role) {
    var r = (role || _role() || '').toLowerCase().trim();
    if (!r || !page) return false;

    var allowed = PAGE_ROLES[page];
    if (!allowed) {
      // Unknown page identifier — default allow (no config = no restriction)
            return true;
    }

    // ── 7F.1G.6 — Strict cross-scope isolation ─────────────────────────────
    // Platform roles (superadmin, platform_admin, platform_staff) can ONLY access
    // the 'superadmin' page — never restaurant operational pages.
    // Restaurant roles can NEVER access the 'superadmin' page.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _isSaPage = (page === 'superadmin');

    if (_isPlatformFn) {
      var _roleIsPlatform = _isPlatformFn(r);
      if (_roleIsPlatform && !_isSaPage) {
        // Platform role attempting to access a restaurant page — hard deny
                return false;
      }
      if (!_roleIsPlatform && _isSaPage) {
        // Restaurant role attempting to access the platform page — hard deny
                return false;
      }
    }

    var myH = _hierarchy(r);

    // Find the minimum hierarchy among listed allowed roles
    var minH = Infinity;
    for (var i = 0; i < allowed.length; i++) {
      var h = _hierarchy(allowed[i]);
      if (h < minH) minH = h;
    }

    // Superadmin passes everything within the platform scope (already guarded above)
    if (r === 'superadmin') return true;

    var result = myH >= minH;

    
    return result;
  }

  // ─── 7F.1D.5 — redirectHome ──────────────────────────────────────────────

  /**
   * redirectHome(base)
   * Send the current user to their default runtime landing page.
   * Delegates to auth.js redirectByRole when available.
   * @param {string} [base='..']
   */
  function redirectHome(base) {
    base = base || '..';

    // 7F.1G.6 — Platform roles always routed to superadmin panel.
    // This guard runs before auth.js delegates so the fallback path is also safe.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    if (_isPlatformFn && _isPlatformFn(_role())) {
      global.location.replace(base + '/superadmin/superadmin.html');
      return;
    }

    if (typeof redirectByRole === 'function') {
      redirectByRole(_role(), base);
      return;
    }
    if (typeof TF_AUTH !== 'undefined') {
      TF_AUTH.redirectByRole(_role(), base);
      return;
    }
    // Fallback: basic role → path map (7F.1G.6: all platform roles → superadmin)
    var map = {
      superadmin:     '/superadmin/superadmin.html',
      platform_admin: '/superadmin/superadmin.html',
      platform_staff: '/superadmin/superadmin.html',
      admin:          '/services/services.html',
      restaurant:     '/services/services.html',
      manager:        '/services/services.html',
      cashier:        '/counter/counter.html',
      kitchen:        '/kitchen/kitchen.html',
      waiter:         '/table/table.html',
      staff:          '/table/table.html',
    };
    var path = map[_role()] || '/services/services.html';
    global.location.replace(base + path);
  }

  // ─── 7F.1D.1 — protect (main entry point) ────────────────────────────────

  /**
   * protect(opts)
   *
   * Call this on DOMContentLoaded on every runtime page.
   * Performs the full guard pipeline:
   *   1. Session existence check → redirect to login if missing
   *   2. Restaurant scope validation → redirect to login if invalid (non-superadmin)
   *   3. Page access check via canAccess() → redirect to role's home if denied
   *   4. Optional single-permission gate (opts.requiredPermission)
   *   5. Applies UIVisibility to page (if available)
   *   6. Applies nav guard (hides unauthorized nav links)
   *   7. Saves workspace via TFSession (if available)
   *
   * @param {{
   *   page: string,                  // page key in PAGE_ROLES
   *   requiredPermission?: string,   // optional TF_AUTH.can() gate
   *   base?: string,                 // path base for redirects (default '..')
   *   skipScopeCheck?: boolean,      // set true for pages where restaurant isn't required
   * }} opts
   */
  function protect(opts) {
    opts = opts || {};
    var page               = opts.page || '';
    var requiredPermission = opts.requiredPermission || null;
    var base               = opts.base || '..';
    var skipScope          = opts.skipScopeCheck || false;

    // ── 1. Session check ────────────────────────────────────────────────────
    if (!_isLoggedIn()) {
            _fireDenied('no_session', page);
      _redirectToLogin(base);
      return;
    }

    // ── 1B. 7F.1H.1 — Inactivity timeout check ─────────────────────────────
    // Before trusting a restored session, verify the user hasn't been idle too long.
    // This catches browser-restored tabs and Electron restarts on shared terminals.
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
            if (typeof clearSession === 'function') clearSession();
      _fireDenied('inactivity_timeout', page);
      _redirectToLogin(base);
      return;
    }

    var role = _role();

    if (!role) {
            _fireDenied('no_role', page);
      _redirectToLogin(base);
      return;
    }

    // ── 2. Restaurant scope validation ─────────────────────────────────────
    // 7F.1G.2 — platform roles (superadmin, platform_admin, platform_staff) have
    // no restaurant scope — skip this check for all of them.
    var _isPlatformFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _skipRestaurantScope = (role === 'superadmin') || (_isPlatformFn && _isPlatformFn(role));
    if (!skipScope && !_skipRestaurantScope) {
      if (!validateScope()) {
                _fireDenied('invalid_scope', page);
        _redirectToLogin(base);
        return;
      }
    }

    // ── 2B. 7F.1G.6 — Cross-runtime scope isolation ────────────────────────
    // Platform roles (superadmin, platform_admin, platform_staff) cannot access
    // restaurant operational runtime pages. Restaurant roles cannot access
    // platform admin pages. This is the core isolation boundary.
    var _scopeFn    = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    var _isSaPage   = (page === 'superadmin');
    var _isRestarantPage = page && !_isSaPage;

    if (_scopeFn && _isSaPage && !_scopeFn(role)) {
      // Restaurant user trying to access platform/superadmin page
            _fireDenied('cross_scope_denied', page);
      redirectHome(base);
      return;
    }

    if (_scopeFn && _isRestarantPage && _scopeFn(role)) {
      // Platform user trying to access restaurant operational page
            _fireDenied('cross_scope_denied', page);
      // Redirect platform users to superadmin panel
      global.location.replace(base + '/superadmin/superadmin.html');
      return;
    }

    // ── 3. Page-level access check ──────────────────────────────────────────
    if (page && !canAccess(page, role)) {
            _fireDenied('page_denied', page);
      redirectHome(base);
      return;
    }

    // ── 4. Permission gate ──────────────────────────────────────────────────
    if (requiredPermission && !_can(requiredPermission)) {
            _fireDenied('permission_denied', page);
      redirectHome(base);
      return;
    }

    // ── 5. Apply UI visibility ──────────────────────────────────────────────
    if (typeof UIVisibility !== 'undefined') {
      UIVisibility.setRole(role);
    }

    // ── 6. Apply nav guard ──────────────────────────────────────────────────
    guardNav();

    // ── 7. Save workspace ──────────────────────────────────────────────────
    if (page && typeof TFSession !== 'undefined' && typeof TFSession.saveWorkspace === 'function') {
      TFSession.saveWorkspace(page);
    }

      }

  // ─── 7F.1D.2 / 7F.1D.3 — guardNav ───────────────────────────────────────

  /**
   * guardNav()
   * Scans the DOM for [data-nav-item] and [data-nav-page] elements and
   * hides those the current role cannot access.
   *
   * HTML usage:
   *   <a data-nav-item="nav-kitchen" href="../kitchen/kitchen.html">Kitchen</a>
   *   <a data-nav-page="intelligence" href="../intelligence/intelligence.html">Analytics</a>
   *   <button data-nav-permission="manageSettings">Settings</button>
   *
   * Also runs UIVisibility.applyToPage() for data-feature elements.
   */
  function guardNav() {
    var role = _role();
    if (!role) return;

    // ── data-nav-item links ────────────────────────────────────────────────
    var navEls = document.querySelectorAll('[data-nav-item]');
    for (var i = 0; i < navEls.length; i++) {
      var el   = navEls[i];
      var navId = el.getAttribute('data-nav-item');
      var item  = _findNavItem(navId);
      if (!item) continue;

      var visible = canAccess(item.page, role)
        && (!item.permission || _can(item.permission));

      _setNavVisibility(el, visible);
    }

    // ── data-nav-page links ────────────────────────────────────────────────
    var pageEls = document.querySelectorAll('[data-nav-page]');
    for (var j = 0; j < pageEls.length; j++) {
      var pel   = pageEls[j];
      var pPage = pel.getAttribute('data-nav-page');
      var pPerm = pel.getAttribute('data-nav-permission') || null;

      var pVisible = canAccess(pPage, role)
        && (!pPerm || _can(pPerm));

      _setNavVisibility(pel, pVisible);
    }

    // ── data-nav-permission standalone gates ──────────────────────────────
    var permEls = document.querySelectorAll('[data-nav-permission]:not([data-nav-page])');
    for (var k = 0; k < permEls.length; k++) {
      var pEl   = permEls[k];
      var perm  = pEl.getAttribute('data-nav-permission');
      _setNavVisibility(pEl, _can(perm));
    }

      }

  function _findNavItem(id) {
    for (var i = 0; i < NAV_ITEMS.length; i++) {
      if (NAV_ITEMS[i].id === id) return NAV_ITEMS[i];
    }
    return null;
  }

  function _setNavVisibility(el, visible) {
    if (visible) {
      el.style.display = '';
      el.removeAttribute('data-nav-hidden');
      el.removeAttribute('aria-hidden');
    } else {
      el.style.display = 'none';
      el.setAttribute('data-nav-hidden', '1');
      el.setAttribute('aria-hidden', 'true');
    }
  }

  // ─── 7F.1D.8 — Routing Stability Helpers ─────────────────────────────────

  /**
   * _redirectToLogin(base)
   * Safe redirect to login; uses replace() so Back button is blocked.
   */
  function _redirectToLogin(base) {
    if (typeof redirectToLogin === 'function') {
      redirectToLogin(base);
      return;
    }
    if (typeof TF_AUTH !== 'undefined') {
      TF_AUTH.redirectToLogin(base);
      return;
    }
    window.location.replace((base || '..') + '/login/login.html');
  }

  /**
   * onRoleInvalidated()
   * 7F.1D.8 — called when a tf:role:invalidated event fires (logout, stale state).
   * Prevents stale-permission usage after session expiry.
   */
  function _onRoleInvalidated() {
        var role = _role();
    if (!role || !_isLoggedIn()) {
            _redirectToLogin('..');
    } else {
      // Re-apply nav guard with potentially updated role
      guardNav();
    }
  }

  // ─── 7F.1D.8 — Stability: listen for session/role events ─────────────────
  global.addEventListener('tf:role:invalidated', _onRoleInvalidated);

  // Also guard against stale state on visibility restore (tab switch / Electron resume)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (!_isLoggedIn()) {
            _redirectToLogin('..');
      return;
    }
    // 7F.1H.1 — Also check inactivity on tab restore (covers background tabs)
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
            if (typeof clearSession === 'function') clearSession();
      _redirectToLogin('..');
    }
  });

  // ─── 7F.1D.4 — Cross-restaurant desync guard ─────────────────────────────
  //
  // On storage events from other tabs, detect if the restaurant context changed.
  // If a different restaurant session was loaded in another tab, block access.
  global.addEventListener('storage', function (e) {
    if (e.key !== 'tf_restaurant_id' && e.key !== 'tf_token') return;
    if (e.key === 'tf_token' && !e.newValue) {
            _redirectToLogin('..');
      return;
    }
    // Restaurant changed in another tab — re-validate scope
    if (e.key === 'tf_restaurant_id' && e.oldValue && e.newValue && e.oldValue !== e.newValue) {
            _redirectToLogin('..');
    }
  });

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.RuntimeRouteGuard = {
    // Main entry point (call on DOMContentLoaded)
    protect       : protect,

    // Access check (for programmatic use)
    canAccess     : canAccess,

    // Navigation visibility
    guardNav      : guardNav,

    // Restaurant scope
    validateScope : validateScope,

    // Redirect to role's default page
    redirectHome  : redirectHome,

    // Register denial callback
    onDenied      : onDenied,

    // Constants (for introspection / tests)
    PAGE_ROLES    : PAGE_ROLES,
    NAV_ITEMS     : NAV_ITEMS,
  };

  // 7F.1G — also add cross-tab storage guard for runtime scope changes
  global.addEventListener('storage', function (e) {
    if (e.key !== 'tf_runtime_scope') return;
    if (e.oldValue && e.newValue && e.oldValue !== e.newValue) {
      // 7F.1G.8 — Distinguish the direction of the scope flip.
      // platform→restaurant: another tab logged into the POS while this tab is on the
      // superadmin panel.  The superadmin panel handles its own auth — no action needed
      // on restaurant pages, but if THIS page is a restaurant page we should revalidate.
      // restaurant→platform: another tab became a platform admin. If THIS page is a
      // restaurant operational page, it should revalidate and may need to redirect.
      const currentPage = (global.location && global.location.pathname) || '';
      const thisPageIsPlatform = currentPage.includes('/superadmin');
      const thisPageIsRestaurant = !thisPageIsPlatform;

      if (e.newValue === 'platform' && thisPageIsRestaurant) {
        // Scope became platform in another tab — our restaurant page might have
        // a stale restaurant session; revalidate so we don't operate on stale state.
                _onRoleInvalidated();
      } else if (e.newValue === 'restaurant' && thisPageIsPlatform) {
        // Restaurant session started in another tab while this is a platform page.
        // Platform page manages its own auth — just log; do not disrupt.
              } else {
        // General scope change (same type) — run role invalidation.
                _onRoleInvalidated();
      }
    }
  });

  
}(window));

/* ── dashboard-permission-guard.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/dashboard-permission-guard.js — TableFlow / NextGenAutomations POS
//  Phase 43.3 — Dashboard Permission Enforcement
//
//  WHAT THIS FILE IS:
//    The single enforcement layer for all permission-gated dashboard actions.
//    Wraps every action call site with a fast, unified can-check that:
//      1. Hides/disables the button in the rendered UI
//      2. Blocks the JS function body (console-triggered calls included)
//      3. Surfaces a consistent toast so the user understands why it failed
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not a billing or settlement engine
//    ✗ Does not modify invoice numbers, payment logic, or order workflows
//    ✗ Does not replace backend middleware (server-side enforcement runs independently)
//
//  LOAD ORDER:
//    1. auth.js / session-manager.js
//    2. role-permission-map.js      (RolePermissionMap)
//    3. runtime-role-context.js     (TF_ROLE_CONTEXT)
//    4. permission-engine.js        (PermissionEngine — preferred checker)
//    5. dashboard-permission-guard.js  ← this file
//    6. dashboard.js                (consumes DashboardPermissionGuard)
//
//  PROTECTED DASHBOARD ACTIONS (Phase 43.3):
//    Action                 Permission key        Min hierarchy
//    ─────────────────────  ────────────────────  ─────────────
//    Reprint Bill           reprint_bill          70  (cashier+)
//    Edit Order             edit_order            90  (manager+)
//    Cancel Order           cancel_order          90  (manager+)
//    Mark Paid              settle_payment        70  (cashier+)
//    Print & Settle         settle_payment        70  (cashier+)
//    View Sensitive Data    view_sensitive_data   70  (cashier+)
//
//  PUBLIC API:
//    DashboardPermissionGuard.can(permission)          → boolean
//    DashboardPermissionGuard.guard(permission, fn)    → void  (blocks if denied)
//    DashboardPermissionGuard.applyToButtons()         → void  (hide/disable on render)
//    DashboardPermissionGuard.PERMISSIONS              → { KEY: 'snake_key', … }
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Permission key constants ─────────────────────────────────────────────
  // snake_case keys that align with RolePermissionMap / TF_PERMISSIONS.
  var PERMISSIONS = {
    REPRINT_BILL        : 'reprint_bill',
    EDIT_ORDER          : 'edit_order',
    CANCEL_ORDER        : 'cancel_order',
    SETTLE_PAYMENT      : 'settle_payment',
    VIEW_SENSITIVE_DATA : 'view_sensitive_data',
    // Phase 43.4 — Settlement workflow permissions
    MARK_PAID           : 'mark_paid',
    SPLIT_PAYMENT       : 'split_payment',
    CONFIRM_SETTLEMENT  : 'settle_payment',  // confirm action maps to settle_payment
  };

  // ─── Denial messages ──────────────────────────────────────────────────────
  var DENIAL_MESSAGES = {
    reprint_bill        : '🚫 You do not have permission to reprint bills.',
    edit_order          : '🚫 Manager or above required to edit orders.',
    cancel_order        : '🚫 Manager or above required to cancel orders.',
    settle_payment      : '🚫 You do not have permission to settle payments.',
    view_sensitive_data : '🚫 You do not have permission to view sensitive order details.',
    // Phase 43.4
    mark_paid           : '🚫 You do not have permission to mark orders as paid.',
    split_payment       : '🚫 Cashier or above required to process split payments.',
  };

  // ─── Button selector map ──────────────────────────────────────────────────
  // Maps permission keys to CSS selectors for rendered dashboard buttons.
  // Applied during applyToButtons() after each render cycle.
  var BUTTON_SELECTORS = {
    reprint_bill        : '.tbl-btn-bill[onclick*="reprintOrderFromDashboard"], .btn-reprint',
    edit_order          : '.tbl-btn-edit[onclick*="editOrder"], .btn-edit-order',
    cancel_order        : '.tbl-btn-cancel[onclick*="cancelOrder"], .btn-cancel[onclick*="cancelOrder"]',
    // Phase 43.4: settle_payment covers Print & Settle, Mark Paid entry points AND the confirm button
    settle_payment      : '.tbl-btn-print-settle[onclick*="openTakeawaySettleModal"], .btn-print-settle[onclick*="openTakeawaySettleModal"], .btn-paid[onclick*="markPaid"], .tbl-btn-paid[onclick*="markPaid"], #settle-confirm-btn, .btn-settle-confirm',
    view_sensitive_data : '.od-sensitive, [data-sensitive="true"]',
    // Phase 43.4 — granular settlement action buttons
    mark_paid           : '.btn-paid[onclick*="markPaid"], .tbl-btn-paid[onclick*="markPaid"], .btn-mark-paid',
    split_payment       : '.btn-split-settle[onclick*="openSplitSettleModal"], #split-settle-confirm-btn, .btn-split-confirm',
  };

  // ─── Core permission checker ──────────────────────────────────────────────
  /**
   * can(permission) → boolean
   *
   * Resolution order (matches runtime-route-guard.js 7F.4.3 pattern):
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
      // TF_ROLE_CONTEXT uses camelCase legacy keys in its permissions map.
      // Try direct first, then try camelCase bridge.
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
        return false;
  }

  // ─── Guard wrapper ────────────────────────────────────────────────────────
  /**
   * guard(permission, fn, args) → void
   *
   * Checks permission. If granted, calls fn(...args).
   * If denied, shows a toast and logs the block — fn is never called.
   *
   * This is the ONLY function dashboard action wrappers should call.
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
            if (typeof global.showToast === 'function') {
        global.showToast(msg, 'error');
      }
    }
  }

  // ─── UI enforcement — hide / disable buttons ──────────────────────────────
  /**
   * applyToButtons() → void
   *
   * Called after every render cycle (loadOrders, filterOrders, openOrderDrawer).
   * For each permission, finds matching buttons and either:
   *   - removes them from the DOM  (hidden mode — default)
   *   - disables + dims them       (disabled mode — for audit visibility)
   *
   * Currently uses hidden mode so unauthorized users see no affordance at all.
   */
  function applyToButtons() {
    var keys = Object.keys(BUTTON_SELECTORS);
    for (var i = 0; i < keys.length; i++) {
      var perm = keys[i];
      var selector = BUTTON_SELECTORS[perm];
      if (!selector) continue;

      var granted = can(perm);
      try {
        var btns = document.querySelectorAll(selector);
        for (var j = 0; j < btns.length; j++) {
          var btn = btns[j];
          if (!granted) {
            // Hide the button entirely — no affordance for unauthorized users
            btn.style.display = 'none';
            btn.setAttribute('data-perm-blocked', perm);
            btn.setAttribute('aria-hidden', 'true');
          } else {
            // Re-enable if it was previously blocked (e.g. after role change)
            if (btn.getAttribute('data-perm-blocked') === perm) {
              btn.style.display = '';
              btn.removeAttribute('data-perm-blocked');
              btn.removeAttribute('aria-hidden');
            }
          }
        }
      } catch (selErr) {
              }
    }
  }

  // ─── Sensitive field enforcement ─────────────────────────────────────────
  /**
   * applyToSensitiveFields() → void
   *
   * Masks phone numbers, customer names, and other PII in the order drawer
   * and order list when view_sensitive_data is not granted.
   */
  function applyToSensitiveFields() {
    var hasAccess = can(PERMISSIONS.VIEW_SENSITIVE_DATA);
    // Order drawer phone field
    var phoneEl = document.getElementById('od-phone');
    if (phoneEl) {
      if (!hasAccess) {
        if (!phoneEl.getAttribute('data-original')) {
          phoneEl.setAttribute('data-original', phoneEl.textContent);
        }
        phoneEl.textContent = '••••••••••';
        phoneEl.title = 'Insufficient permissions to view contact details';
      } else if (phoneEl.getAttribute('data-original')) {
        phoneEl.textContent = phoneEl.getAttribute('data-original');
        phoneEl.removeAttribute('data-original');
        phoneEl.title = '';
      }
    }
    // Any element tagged data-sensitive="true" by rendering code
    var sensitiveEls = document.querySelectorAll('[data-sensitive="true"]');
    for (var i = 0; i < sensitiveEls.length; i++) {
      var el = sensitiveEls[i];
      if (!hasAccess) {
        if (!el.getAttribute('data-original')) {
          el.setAttribute('data-original', el.textContent);
        }
        el.textContent = '••••••';
        el.classList.add('perm-masked');
      } else if (el.getAttribute('data-original')) {
        el.textContent = el.getAttribute('data-original');
        el.removeAttribute('data-original');
        el.classList.remove('perm-masked');
      }
    }
  }

  // ─── Full enforcement pass ────────────────────────────────────────────────
  /**
   * enforce() → void
   *
   * Runs all UI enforcement in one call. Dashboard calls this after every
   * render: loadOrders(), filterOrders(), openOrderDrawer().
   */
  function enforce() {
    applyToButtons();
    applyToSensitiveFields();
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────
  function _currentRole() {
    var ctx = global.TF_ROLE_CONTEXT || global._TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.role === 'function') return ctx.role();
    return localStorage.getItem('role') || '(unknown)';
  }

  // ─── Global exposure ──────────────────────────────────────────────────────
  global.DashboardPermissionGuard = {
    can         : can,
    guard       : guard,
    enforce     : enforce,
    applyToButtons        : applyToButtons,
    applyToSensitiveFields: applyToSensitiveFields,
    PERMISSIONS : PERMISSIONS,
  };

  
}(window));

/* ── kot-permission-guard.js ── */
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
            return false;
    }

    // Guard: don't double-wrap
    if (runtime._kotPermGuardApplied) {
            return true;
    }

    // ── Wrap sendKOT ──────────────────────────────────────────────────────
    var _origSendKOT = runtime.sendKOT;
    runtime.sendKOT = function (ctx) {
      if (!can(PERMISSIONS.SEND_KOT)) {
        var msg = DENIAL_MESSAGES[PERMISSIONS.SEND_KOT];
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
        enforce();
  });
  global.addEventListener('OPERATOR_CHANGED', function () {
    enforce();
  });

  // ─── Init log ─────────────────────────────────────────────────────────────
  
}(window));


/* ── invoice-lifecycle-manager.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/invoice-lifecycle-manager.js — TableFlow Phase 7H.3.A
//  Finalized Invoice Number Engine (upgraded from Phase 7H.1)
//
//  PHASE 7H.2 CHANGES (Finalized Invoice Number Engine)
//  ─────────────────────────────────────────────────────────────────────────
//  1. _formatInvoiceNumber() now reads invoicePrefix + financialYear from
//     BillingConfigManager at generation time — no more hardcoded 'INV-' prefix.
//     Supports any configured format: BILL-2025-26-0001, INV-0001, RESTO-2025-0001.
//
//  2. Dual-sequence bug eliminated: InvoiceLifecycleManager owns the single
//     canonical invoice sequence (tf_inv_seq / tf_inv_fy).
//     BillingConfigManager.getBillNumber() is no longer called for finalized
//     invoices — it remains available only for informal preview/temp numbering.
//
//  3. New public API:
//       restoreSequence()     — crash-safe sequence recovery (returns max seq found)
//       reserveInvoice(ctx)   — reserve a number before backend call (returns placeholder)
//       confirmReservation()  — confirm reserved → active after backend success
//       cancelReservation()   — abandon reservation; seq slot remains consumed (no reuse)
//
//  4. New events added to pipeline:
//       invoice:number_generated  — sequence slot assigned (before record written)
//       invoice:reserved          — reservation created (before backend call)
//       invoice:restored          — after restoreSequence() completes
//
//  5. Phase guard updated to '7H.2'.
//
//  6. status() now includes invoicePrefix and format sample.
//
//  UNCHANGED from 7H.1:
//  ─────────────────────────────────────────────────────────────────────────
//  • All existing public API methods and signatures
//  • Storage keys (tf_inv_seq, tf_inv_fy, tf_inv_*, tf_ord_inv_*)
//  • 3-layer architecture (Order ID / Invoice Number / Print Sequence)
//  • EventBus bridge, concurrency lock, idempotency guard
//  • Print-Only flows never call createInvoice() — rule unchanged
//  • Reprint / void / payment-linkage / audit-trail behaviour
//
//  ARCHITECTURE — 3-LAYER BILLING SYSTEM
//  ─────────────────────────────────────────────────────────────────────────
//
//  LAYER 1 — ORDER ID  (Internal lifecycle tracking)
//    • Generated at finalized save (printAndSave / kotAndPrint)
//    • Format:  ORD-XXXX-NNNNNN  (e.g. ORD-8F2K-000245)
//    • Permanent — never changes, never reused
//    • Used by: dashboard, analytics, intelligence, kitchen, payment, ledger
//
//  LAYER 2 — INVOICE NUMBER  (Customer-facing finalized number)
//    • Generated ONLY for finalized (saved) orders
//    • Format:  INV-YYYY-YY-NNNN  (e.g. INV-2025-26-0001)
//    • Sequential, unique, permanent — never reused even on void/cancel
//    • Used by: printed bill, GST invoice, accounting, audit, settlement
//    ⚠ NEVER generated for PRINT ONLY, temp prints, or previews
//
//  LAYER 3 — PRINT SEQUENCE  (Audit/security print tracking)
//    • Every print action tracked: PRINT #1, REPRINT #2, REPRINT #3 …
//    • Tracks: print count, timestamps, cashier identity
//    ⚠ Reprints NEVER create new invoice numbers
//
//  FLOW
//  ─────────────────────────────────────────────────────────────────────────
//    Order placed (draft)
//        ↓ printAndSave() / kotAndPrint()
//    InvoiceLifecycleManager.createInvoice(ctx)
//        ↓
//    Layer 1: orderId assigned (permanent)
//    Layer 2: invoiceNumber assigned (permanent, sequential)
//    Layer 3: printSequence = 1, PRINT #1
//        ↓
//    invoice:created + invoice:printed emitted
//        ↓
//    Reprint → InvoiceLifecycleManager.recordReprint(invoiceNumber, cashier)
//        ↓
//    Layer 3: printSequence++, REPRINT #N
//        ↓
//    invoice:reprinted emitted (NO new invoice number)
//        ↓
//    Void  → InvoiceLifecycleManager.voidInvoice(invoiceNumber, reason)
//        ↓
//    Status = CANCELLED, record preserved forever
//        ↓
//    invoice:voided emitted
//
//  EVENT PIPELINE (all via existing eventBus — NO duplicate event system)
//  ─────────────────────────────────────────────────────────────────────────
//    invoice:created    — new invoice assigned (Layer 1 + 2 locked)
//    invoice:printed    — first print (Layer 3 = PRINT #1)
//    invoice:reprinted  — reprint recorded (Layer 3 incremented, no new invoice)
//    invoice:voided     — invoice cancelled (record kept, never deleted)
//    invoice:linked     — invoice linked to a payment / settlement record
//
//  STORAGE KEYS
//  ─────────────────────────────────────────────────────────────────────────
//    tf_inv_seq              — current invoice sequence counter (integer)
//    tf_inv_fy               — financial year when sequence was last used
//    tf_inv_{invoiceNumber}  — individual invoice record (JSON)
//    tf_ord_inv_{orderId}    — orderId → invoiceNumber lookup index
//
//  DUPLICATE PREVENTION
//  ─────────────────────────────────────────────────────────────────────────
//    ✅ In-memory creation lock (_creationLock) — blocks concurrent calls
//    ✅ Idempotency: createInvoice() for an existing orderId returns same record
//    ✅ Sequence persisted atomically before invoice record is written
//    ✅ PRINT ONLY flow must never call createInvoice()
//
//  COMPATIBILITY
//  ─────────────────────────────────────────────────────────────────────────
//    ✅ Uses existing eventBus (eventbus.js) — zero new event infrastructure
//    ✅ Uses existing BillingConfigManager for financialYear + orderPrefix
//    ✅ Reads cashier identity from existing auth.js / localStorage pattern
//    ✅ Electron-safe — no Node.js APIs, pure IIFE, no ESM
//    ✅ Compatible with: takeaway, dine-in, delivery, split bills,
//       partial payments, reprints, offline queue
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//    1. shared/eventbus.js
//    2. shared/auth.js
//    3. shared/billing-config-manager.js
//    4. shared/invoice-lifecycle-manager.js   ← this file
//    5. shared/order-lifecycle-engine.js  (calls createInvoice on save)
//    6. counter.js / dashboard.js
//
//  USAGE (counter.js / order-lifecycle-engine.js)
//  ─────────────────────────────────────────────────────────────────────────
//    // On printAndSave / kotAndPrint — AFTER backend save succeeds:
//    var record = InvoiceLifecycleManager.createInvoice({
//      orderId:    ctx.orderId,
//      table:      ctx.table,
//      total:      ctx.total,
//      cashier:    currentUserName,
//      orderType:  'dine-in' | 'takeaway' | 'delivery',
//    });
//    // record.invoiceNumber  → e.g. "INV-2025-26-0001"
//    // record.orderId        → e.g. "ORD-8F2K-000245"
//    // record.printLabel     → e.g. "PRINT #1"
//
//    // On reprint:
//    InvoiceLifecycleManager.recordReprint(invoiceNumber, cashierName);
//
//    // On void/cancel:
//    InvoiceLifecycleManager.voidInvoice(invoiceNumber, 'customer request');
//
//    // Dashboard search:
//    InvoiceLifecycleManager.findByOrderId(orderId);
//    InvoiceLifecycleManager.findByInvoiceNumber(invoiceNumber);
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.InvoiceLifecycleManager && global.InvoiceLifecycleManager._phase === '7H.DB') {
        return;
  }

  // ─── Storage key constants ────────────────────────────────────────────────
  // NOTE: These key functions are NO LONGER used for localStorage.
  // _rid() is still needed for restaurant scoping in API calls.

  function _rid() {
    try {
      if (typeof getRestaurantId === 'function') {
        var id = getRestaurantId();
        if (id) return id;
      }
    } catch (e) {}
    return 'DEFAULT';
  }

  // ─── Invoice status values ────────────────────────────────────────────────

  var STATUS = {
    ACTIVE:     'ACTIVE',
    CANCELLED:  'CANCELLED',
    SETTLED:    'SETTLED',
    RESERVED:   'RESERVED',   // Phase 7H.2 — reserved before backend confirmation
  };

  // ─── Concurrency lock (prevents duplicate invoice on rapid double-tap) ────

  var _creationLock = {};     // { [orderId]: true } — in-memory only

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) {
          } else {
          }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
          } else {
          }
  }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try {
        eventBus.emit(event, payload || {});
        _log('→ emitted [' + event + ']', payload);
      } catch (e) {
        _warn('emit error for [' + event + ']:', e);
      }
    } else {
      _warn('eventBus not available — event dropped: ' + event);
    }
  }

  // ─── Financial year helper ────────────────────────────────────────────────

  function _getFinancialYear() {
    // Prefer BillingConfigManager (source of truth)
    if (typeof BillingConfigManager !== 'undefined' &&
        typeof BillingConfigManager.get === 'function') {
      var cfg = BillingConfigManager.get();
      if (cfg && cfg.financialYear) return cfg.financialYear;
    }
    // Fallback: compute from current date (Apr–Mar Indian FY)
    var now = new Date();
    var yr  = now.getFullYear();
    var mon = now.getMonth() + 1;   // 1-indexed
    var fyStart = (mon >= 4) ? yr : yr - 1;
    var fyEnd   = (fyStart + 1) % 100;
    return fyStart + '-' + String(fyEnd).padStart(2, '0');
  }

  // ─── Cashier identity helper ──────────────────────────────────────────────
  // Phase 7H.6.A — Fixed resolution chain (was returning 'Unknown' due to
  // missing getCurrentUser() and wrong tf_user field names).

  function _getCurrentCashier() {
    // 1. CurrentStaff — Phase 7F.3.3 runtime operator (most reliable)
    try {
      if (typeof CurrentStaff !== 'undefined') {
        var _op = CurrentStaff.get();
        if (_op && _op.name) {
                    return _op.name;
        }
      }
    } catch (_) {}

    // 2. TFSession.current() — live session snapshot
    try {
      if (typeof TFSession !== 'undefined') {
        var _sess = TFSession.current();
        if (_sess && _sess.userId) {
                    return _sess.userId;
        }
      }
    } catch (_) {}

    // 3. TF_ROLE_CONTEXT — auth.js runtime context
    try {
      if (typeof TF_ROLE_CONTEXT !== 'undefined' && typeof TF_ROLE_CONTEXT.isLoggedIn === 'function' && TF_ROLE_CONTEXT.isLoggedIn()) {
        var _ctxUser = JSON.parse(localStorage.getItem('tf_user') || 'null');
        if (_ctxUser) {
          var _ctxName = _ctxUser.fullName || _ctxUser.name || _ctxUser.userId || _ctxUser.email || '';
          if (_ctxName) {
                        return _ctxName;
          }
        }
      }
    } catch (_) {}

    // 4. Direct tf_user localStorage — correct field order (fullName > name > userId > email)
    try {
      var raw = localStorage.getItem('tf_user');
      if (raw) {
        var user = JSON.parse(raw);
        var name = (user && (user.fullName || user.name || user.userId || user.email)) || '';
        if (name) {
                    return name;
        }
      }
    } catch (e) {}

    // 5. Legacy globals
    if (typeof currentUserName !== 'undefined' && currentUserName) return currentUserName;
    var legacyId = localStorage.getItem('tf_user_id') || localStorage.getItem('userName') || '';
    if (legacyId) return legacyId;

        return '';   // empty string, NOT 'Unknown' — callers add fallback display
  }

  // ─── Sequence number — atomic localStorage increment ─────────────────────
  //
  // CRITICAL: sequence is incremented BEFORE the invoice record is written.
  // This ensures even if the record write fails, the sequence slot is consumed
  // (no gaps, no duplicates).  The orphaned slot is recoverable via audit.
  //
  // Resets to 1 when financial year changes.

  // ── In-memory sequence cache (used only as fallback if server is unreachable) ──
  var _memSeq = 0;
  var _memFy  = '';

  // _nextInvoiceSeq is now ASYNC — always fetches from server.
  // Returns a Promise<number>.
  // Falls back to in-memory counter ONLY if server is unreachable (offline).
  function _nextInvoiceSeq(fy) {
    return new Promise(function (resolve) {
      try {
        var base    = (typeof tfApiBase    === 'function') ? tfApiBase()    : window.location.origin;
        var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('tf_token') || '') };

        fetch(base + '/api/invoices/next-sequence', {
          method:  'POST',
          headers: headers,
          body:    JSON.stringify({ financialYear: fy, restaurantId: _rid() }),
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data && typeof data.seq === 'number') {
            _memSeq = data.seq;
            _memFy  = fy;
                        resolve(data.seq);
          } else {
            _warn('[SEQ] Server returned invalid seq — falling back to in-memory');
            _memSeq = (_memFy === fy ? _memSeq : 0) + 1;
            _memFy  = fy;
            resolve(_memSeq);
          }
        })
        .catch(function (e) {
          _warn('[SEQ] Server unreachable — using in-memory fallback: ' + e.message);
          _memSeq = (_memFy === fy ? _memSeq : 0) + 1;
          _memFy  = fy;
          resolve(_memSeq);
        });
      } catch (e) {
        _memSeq = (_memFy === fy ? _memSeq : 0) + 1;
        _memFy  = fy;
        resolve(_memSeq);
      }
    });
  }

  // ─── Invoice prefix resolver ──────────────────────────────────────────────
  //  Phase 7H.2: reads invoicePrefix from BillingConfigManager so format
  //  honours the restaurant's configured prefix (BILL, INV, RESTO, etc.)

  function _getInvoicePrefix() {
    if (typeof BillingConfigManager !== 'undefined' &&
        typeof BillingConfigManager.get === 'function') {
      var cfg = BillingConfigManager.get();
      if (cfg && cfg.invoicePrefix) return cfg.invoicePrefix.toUpperCase();
    }
    return 'INV';   // safe default
  }

  // ─── Format invoice number ────────────────────────────────────────────────
  //  Phase 7H.2: uses configurable prefix from BillingConfigManager
  //  Produces:  PREFIX-YYYY-YY-NNNN  e.g. BILL-2025-26-0001

  function _formatInvoiceNumber(fy, seq) {
    var prefix = _getInvoicePrefix();
    return prefix + '-' + fy + '-' + String(seq).padStart(4, '0');
  }

  // ─── Storage helpers ──────────────────────────────────────────────────────

  // ─── Server sync helpers (Phase 7H.SERVER) ───────────────────────────────
  // Fire-and-forget: save to server in background. Never blocks the POS flow.
  // Uses tfPost/tfPatch from shared/api.js when available, falls back to fetch.

  function _serverUpsert(record) {
    try {
      var base    = (typeof tfApiBase    === 'function') ? tfApiBase()    : window.location.origin;
      var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('tf_token') || '') };

      fetch(base + '/api/invoices', {
        method:  'POST',
        headers: headers,
        body:    JSON.stringify(record),
      }).then(function (res) {
        if (!res.ok) res.json().then(function (d) {
          _warn('[SERVER SYNC] POST /api/invoices failed — ' + (d && d.message ? d.message : res.status));
        }).catch(function(){});
      }).catch(function (e) {
        _warn('[SERVER SYNC] POST /api/invoices network error — ' + e.message);
      });
    } catch (e) {
      _warn('[SERVER SYNC] _serverUpsert threw unexpectedly', e);
    }
  }

  // _serverPatch — send a PATCH for updates (reprint, void, payment link)
  function _serverPatch(invoiceNumber, patch) {
    try {
      var base    = (typeof tfApiBase    === 'function') ? tfApiBase()    : window.location.origin;
      var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('tf_token') || '') };

      fetch(base + '/api/invoices/' + encodeURIComponent(invoiceNumber), {
        method:  'PATCH',
        headers: headers,
        body:    JSON.stringify(patch),
      }).then(function (res) {
        if (!res.ok) res.json().then(function (d) {
          _warn('[SERVER PATCH] PATCH /api/invoices/' + invoiceNumber + ' failed — ' + (d && d.message ? d.message : res.status));
        }).catch(function(){});
      }).catch(function (e) {
        _warn('[SERVER PATCH] network error — ' + e.message);
      });
    } catch (e) {
      _warn('[SERVER PATCH] threw unexpectedly', e);
    }
  }

  // ─── In-memory record cache (invoiceNumber → record) ─────────────────────
  // This is the ONLY local store. Nothing is ever written to localStorage.
  var _cache = {};   // { [invoiceNumber]: record }
  var _ordCache = {}; // { [orderId]: invoiceNumber }

  /**
   * syncFromServer()
   * Downloads all invoices from MongoDB into in-memory cache.
   * Called once at startup. No localStorage writes.
   */
  function syncFromServer() {
    return new Promise(function (resolve) {
      try {
        var base    = (typeof tfApiBase    === 'function') ? tfApiBase()    : window.location.origin;
        var headers = (typeof tfAuthHeaders === 'function') ? tfAuthHeaders() : { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('tf_token') || '') };

        fetch(base + '/api/invoices?limit=5000', {
          method:  'GET',
          headers: headers,
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          var list = (data && Array.isArray(data.invoices)) ? data.invoices : [];
          // ── FIX: clear in-place instead of reassigning ────────────────────
          // _cache is exposed by reference on window.InvoiceLifecycleManager._cache.
          // Reassigning (_cache = {}) breaks that reference so BillingConfigManager
          // always sees an empty object → maxSeq=0 → sequence resets to 0001.
          // Clearing key-by-key keeps the same object reference intact.
          Object.keys(_cache).forEach(function(k) { delete _cache[k]; });
          Object.keys(_ordCache).forEach(function(k) { delete _ordCache[k]; });
          // ─────────────────────────────────────────────────────────────────
          var maxSeq = 0;
          var maxFy  = '';

          list.forEach(function (inv) {
            if (!inv || !inv.invoiceNumber) return;
            _cache[inv.invoiceNumber] = inv;
            if (inv.orderId) _ordCache[inv.orderId] = inv.invoiceNumber;
            if (typeof inv.seq === 'number' && inv.seq > maxSeq) {
              maxSeq = inv.seq;
              maxFy  = inv.financialYear || '';
            }
          });

          // Seed in-memory sequence counter from server data
          if (maxSeq > _memSeq) { _memSeq = maxSeq; _memFy = maxFy; }

          // Populate ledger from fresh cache
          if (typeof InvoiceLedgerManager !== 'undefined' &&
              typeof InvoiceLedgerManager.rebuildFromList === 'function') {
            InvoiceLedgerManager.rebuildFromList(list);
          }

          _log('[SERVER SYNC] syncFromServer — loaded ' + list.length + ' invoices into memory.');
          resolve(list.length);
        })
        .catch(function (e) {
          _warn('[SERVER SYNC] syncFromServer fetch error: ' + e.message);
          resolve(0);
        });
      } catch (e) {
        _warn('[SERVER SYNC] syncFromServer threw unexpectedly', e);
        resolve(0);
      }
    });
  }

  function _saveRecord(record) {
    // 1. Update in-memory cache (instant, synchronous)
    _cache[record.invoiceNumber] = record;
    if (record.orderId) _ordCache[record.orderId] = record.invoiceNumber;

    // 2. Persist to MongoDB (fire-and-forget — never blocks POS)
    _serverUpsert(record);
  }

  function _updateRecord(record) {
    // For updates (reprint, void, payment) — cache + PATCH to server
    _cache[record.invoiceNumber] = record;
    if (record.orderId) _ordCache[record.orderId] = record.invoiceNumber;
    _serverPatch(record.invoiceNumber, record);
  }

  function _loadRecord(invoiceNumber) {
    // Always check in-memory cache first (populated by syncFromServer on startup)
    if (_cache[invoiceNumber]) return _cache[invoiceNumber];
    return null;
  }

  function _lookupByOrderId(orderId) {
    var invNum = _ordCache[orderId];
    if (invNum) return _loadRecord(invNum);
    return null;
  }

  // ─── Print label helper ───────────────────────────────────────────────────

  function _printLabel(count) {
    return count === 1 ? 'PRINT #1' : 'REPRINT #' + count;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * createInvoice(ctx)
   *
   * Called by OrderLifecycleEngine after a FINALIZED save (printAndSave /
   * kotAndPrint) — NEVER from printOnly / PRINT ONLY flows.
   *
   * Assigns:
   *   Layer 1 — orderId (from ctx; already created by counter/OLE)
   *   Layer 2 — invoiceNumber (permanent, sequential)
   *   Layer 3 — printSequence = 1 (PRINT #1)
   *
   * Idempotent: if orderId already has an invoice, returns existing record.
   *
   * @param {object} ctx
   *   ctx.orderId    {string}  — required
   *   ctx.table      {string}  — table / 'Takeaway' / 'Delivery'
   *   ctx.total      {number}  — order total
   *   ctx.cashier    {string}  — optional; falls back to current user
   *   ctx.orderType  {string}  — 'dine-in' | 'takeaway' | 'delivery'
   *   ctx.paymentMode{string}  — 'cash' | 'upi' | 'card' | etc.
   *
   * @returns {object} invoice record
   */
  function createInvoice(ctx) {
    if (!ctx || !ctx.orderId) {
      _warn('createInvoice() called without orderId — aborting');
      return Promise.resolve(null);
    }

    var orderId = ctx.orderId;

    // ── Idempotency: return existing record if already created ────────────
    var existing = _lookupByOrderId(orderId);
    if (existing) {
      _log('[INVOICE LINKAGE] Existing invoice found for orderId ' + orderId + ' → ' + existing.invoiceNumber);
                  return Promise.resolve(existing);
    }

    // ── Concurrency lock ──────────────────────────────────────────────────
    if (_creationLock[orderId]) {
      _warn('createInvoice() already in progress for ' + orderId + ' — duplicate call blocked');
      return Promise.resolve(null);
    }
    _creationLock[orderId] = true;

    var fy      = _getFinancialYear();
    var cashier = ctx.cashier || _getCurrentCashier();
    var now     = Date.now();

    return _nextInvoiceSeq(fy).then(function (seq) {
      var invoiceNumber = _formatInvoiceNumber(fy, seq);

                  _emit('invoice:number_generated', { orderId: orderId, invoiceNumber: invoiceNumber, financialYear: fy, seq: seq, cashier: cashier, ts: now });

      var record = {
        orderId:       orderId,
        invoiceNumber: invoiceNumber,
        financialYear: fy,
        seq:           seq,
        status:        STATUS.ACTIVE,
        printCount:    1,
        printLabel:    'PRINT #1',
        printHistory:  [{ count: 1, label: 'PRINT #1', cashier: cashier, ts: now, tsIso: new Date(now).toISOString() }],
        table:         ctx.table       || '',
        total:         ctx.total       || 0,
        orderType:     ctx.orderType   || 'dine-in',
        paymentMode:   ctx.paymentMode || '',
        customerName:  ctx.customerName || ctx.name   || '',
        mobileNumber:  ctx.mobileNumber || ctx.phone  || ctx.mobile || '',
        cashier:       cashier,
        cashierName:   cashier,
        cashierRole:   ctx.cashierRole  || '',
        cashierEmail:  ctx.cashierEmail || '',
        cashierId:     ctx.cashierId    || '',
        restaurantId:  _rid(),
        createdAt:     now,
        createdAtIso:  new Date(now).toISOString(),
        paymentStatus:     'pending',
        paymentHistory:    [],
        settlementHistory: [],
        refundHistory:     [],
        totalAmount:   ctx.total || 0,
        paidAmount:    0,
        pendingAmount: ctx.total || 0,
        paymentLifecycle: null,
      };

      _saveRecord(record);
      delete _creationLock[orderId];

                        
      _emit('invoice:created', { orderId: orderId, invoiceNumber: invoiceNumber, financialYear: fy, cashier: cashier, cashierName: cashier, cashierRole: ctx.cashierRole || '', cashierEmail: ctx.cashierEmail || '', cashierId: ctx.cashierId || '', table: record.table, total: record.total, customerName: record.customerName, mobileNumber: record.mobileNumber, ts: now });
      _emit('invoice:printed',  { orderId: orderId, invoiceNumber: invoiceNumber, printCount: 1, printLabel: 'PRINT #1', cashier: cashier, cashierName: cashier, ts: now });

      _log('✅ Invoice created: ' + invoiceNumber + ' ↔ ' + orderId);
      return record;
    }).catch(function (e) {
      delete _creationLock[orderId];
      _warn('createInvoice() failed: ' + e.message);
      return null;
    });
  }

  /**
   * recordReprint(invoiceNumber, cashier)
   *
   * Called whenever a finalized bill is reprinted.
   * Increments Layer 3 print sequence.
   * NEVER creates a new invoice number.
   *
   * @param {string} invoiceNumber  — from existing invoice record
   * @param {string} [cashier]      — who triggered the reprint
   * @returns {object|null}         — updated record
   */
  function recordReprint(invoiceNumber, cashier) {
    if (!invoiceNumber) {
      _warn('recordReprint() called without invoiceNumber');
      return null;
    }

    var record = _loadRecord(invoiceNumber);
    if (!record) {
      _warn('recordReprint() — no record found for: ' + invoiceNumber);
      return null;
    }

    var who    = cashier || _getCurrentCashier();
    var now    = Date.now();
    var count  = (record.printCount || 1) + 1;
    var label  = _printLabel(count);

    record.printCount = count;
    record.printLabel = label;
    record.printHistory = record.printHistory || [];
    record.printHistory.push({
      count:   count,
      label:   label,
      cashier: who,
      ts:      now,
      tsIso:   new Date(now).toISOString(),
    });

    _updateRecord(record);
                    // (legacy tags kept for backward compat)
        
    // ── Phase 7H.3.A — emit invoice:print_count_updated (new event) ───────
    _emit('invoice:print_count_updated', {
      orderId:       record.orderId,
      invoiceNumber: invoiceNumber,
      printCount:    count,
      printLabel:    label,
      cashier:       who,
      ts:            now,
    });

    _emit('invoice:reprinted', {
      orderId:       record.orderId,
      invoiceNumber: invoiceNumber,
      printCount:    count,
      printLabel:    label,
      cashier:       who,
      ts:            now,
    });

    _log('✅ Reprint recorded: ' + invoiceNumber + ' → ' + label);
    return record;
  }

  /**
   * recordReprintByOrderId(orderId, cashier)
   *
   * Convenience wrapper — looks up invoice by orderId then calls recordReprint().
   * counter.js can use this without needing to track invoiceNumber separately.
   *
   * @param {string} orderId
   * @param {string} [cashier]
   * @returns {object|null}
   */
  function recordReprintByOrderId(orderId, cashier) {
    var record = _lookupByOrderId(orderId);
    if (!record) {
      _warn('recordReprintByOrderId() — no invoice found for orderId: ' + orderId);
      return null;
    }
    return recordReprint(record.invoiceNumber, cashier);
  }

  /**
   * voidInvoice(invoiceNumber, reason)
   *
   * Marks an invoice as CANCELLED.
   * NEVER deletes the record — audit trail is permanent.
   * NEVER reuses the invoice number.
   *
   * @param {string} invoiceNumber
   * @param {string} [reason]
   * @returns {object|null}  updated record
   */
  function voidInvoice(invoiceNumber, reason) {
    if (!invoiceNumber) {
      _warn('voidInvoice() called without invoiceNumber');
      return null;
    }

    var record = _loadRecord(invoiceNumber);
    if (!record) {
      _warn('voidInvoice() — no record found for: ' + invoiceNumber);
      return null;
    }

    if (record.status === STATUS.CANCELLED) {
      _warn('voidInvoice() — already cancelled: ' + invoiceNumber);
      return record;
    }

    var now = Date.now();
    record.status    = STATUS.CANCELLED;
    record.voidedAt  = now;
    record.voidedAtIso = new Date(now).toISOString();
    record.voidReason  = reason || '';
    record.voidedBy    = _getCurrentCashier();

    _updateRecord(record);

    _emit('invoice:voided', {
      orderId:       record.orderId,
      invoiceNumber: invoiceNumber,
      reason:        record.voidReason,
      voidedBy:      record.voidedBy,
      ts:            now,
    });

        _log('✅ Invoice voided: ' + invoiceNumber + ' (reason: ' + (reason || 'unspecified') + ')');
    return record;
  }

  /**
   * linkPayment(invoiceNumber, paymentInfo)
   *
   * Attach payment data to the invoice record.
   * Keeps invoice ↔ payment history in sync.
   *
   * @param {string} invoiceNumber
   * @param {object} paymentInfo
   *   paymentInfo.mode       {string}  — 'cash' | 'upi' | 'card' | 'split'
   *   paymentInfo.amount     {number}
   *   paymentInfo.status     {string}  — 'paid' | 'partial' | 'refunded'
   *   paymentInfo.reference  {string}  — txn ID / ref
   * @returns {object|null}  updated record
   */
  function linkPayment(invoiceNumber, paymentInfo) {
    if (!invoiceNumber || !paymentInfo) {
      _warn('linkPayment() — missing invoiceNumber or paymentInfo');
      return null;
    }

    var record = _loadRecord(invoiceNumber);
    if (!record) {
      _warn('linkPayment() — no record found for: ' + invoiceNumber);
      return null;
    }

    var now = Date.now();
    record.paymentStatus = paymentInfo.status || 'paid';
    record.paymentMode   = paymentInfo.mode   || record.paymentMode;

    // Phase 7H.10 — Store payment lifecycle financial fields on the invoice record
    // These are written by PaymentLifecycleEngine.settle() / recordPartial() via
    // _persistLifecycle(), but linkPayment() also updates them directly so that
    // callers who use linkPayment() directly get consistent data.
    if (typeof paymentInfo.amount === 'number' && paymentInfo.amount > 0) {
      record.paidAmount    = paymentInfo.amount;
      record.totalAmount   = record.totalAmount || record.total || 0;
      record.pendingAmount = Math.max(0, Math.round(((record.totalAmount || 0) - record.paidAmount) * 100) / 100);
    }
    if (paymentInfo.settledBy) record.settledBy = paymentInfo.settledBy;

    record.paymentHistory = record.paymentHistory || [];
    record.paymentHistory.push({
      mode:      paymentInfo.mode      || '',
      amount:    paymentInfo.amount    || 0,
      status:    paymentInfo.status    || 'paid',
      reference: paymentInfo.reference || '',
      ts:        now,
      tsIso:     new Date(now).toISOString(),
    });

    if (paymentInfo.status === 'paid' || paymentInfo.status === 'settled') {
      record.status     = STATUS.SETTLED;
      record.settledAt  = now;
      record.settledAtIso = new Date(now).toISOString();
    }

    _updateRecord(record);

    _emit('invoice:linked', {
      orderId:       record.orderId,
      invoiceNumber: invoiceNumber,
      paymentStatus: record.paymentStatus,
      paymentMode:   record.paymentMode,
      ts:            now,
    });

    _log('✅ Payment linked: ' + invoiceNumber + ' → ' + paymentInfo.status);
    return record;
  }

  /**
   * markSettled(invoiceNumber, settlementData)
   *
   * Convenience wrapper to mark invoice as fully settled.
   *
   * @param {string} invoiceNumber
   * @param {object} [settlementData]  — { mode, amount, reference }
   * @returns {object|null}
   */
  function markSettled(invoiceNumber, settlementData) {
    var data = Object.assign({ status: 'settled' }, settlementData || {});
    return linkPayment(invoiceNumber, data);
  }

  // ─── Lookup / search (dashboard ↔ invoice linkage) ───────────────────────

  /**
   * findByInvoiceNumber(invoiceNumber)
   *
   * Instant lookup by invoice number.
   * Dashboard search bar uses this.
   *
   * @param {string} invoiceNumber  — e.g. 'INV-2025-26-0001'
   * @returns {object|null}
   */
  function findByInvoiceNumber(invoiceNumber) {
    if (!invoiceNumber) return null;
    var record = _loadRecord(invoiceNumber);
    if (record) {
          }
    return record;
  }

  /**
   * findByOrderId(orderId)
   *
   * Instant lookup by internal order ID.
   * Dashboard search bar uses this.
   *
   * @param {string} orderId  — e.g. 'ORD-8F2K-000245'
   * @returns {object|null}
   */
  function findByOrderId(orderId) {
    if (!orderId) return null;
    var record = _lookupByOrderId(orderId);
    if (record) {
          }
    return record;
  }

  /**
   * search(query)
   *
   * Searches both orderId and invoiceNumber against in-memory cache.
   * Accepts partial prefix match (e.g. 'INV-2025-26', 'ORD-8F2K').
   * Cache is populated by syncFromServer() on startup.
   *
   * @param {string} query
   * @returns {object[]}  array of matching invoice records
   */
  function search(query) {
    if (!query) return [];
    var q = query.toUpperCase().trim();
    var results = [];

    var keys = Object.keys(_cache);
    for (var i = 0; i < keys.length; i++) {
      var rec = _cache[keys[i]];
      if (!rec) continue;
      if ((rec.invoiceNumber && rec.invoiceNumber.toUpperCase().indexOf(q) !== -1) ||
          (rec.orderId        && rec.orderId.toUpperCase().indexOf(q)        !== -1)) {
        results.push(rec);
      }
    }
    return results;
  }

  // ─── Audit helpers ────────────────────────────────────────────────────────

  /**
   * getAuditTrail(invoiceNumber)
   *
   * Returns full audit object:
   *   - who created the invoice
   *   - full print history (who printed, when, how many times)
   *   - payment history
   *   - void info (if applicable)
   *
   * @param {string} invoiceNumber
   * @returns {object|null}
   */
  function getAuditTrail(invoiceNumber) {
    var record = _loadRecord(invoiceNumber);
    if (!record) return null;

    return {
      invoiceNumber:     record.invoiceNumber,
      orderId:           record.orderId,
      status:            record.status,
      createdBy:         record.cashier,
      createdAt:         record.createdAtIso,
      printCount:        record.printCount,
      printHistory:      record.printHistory  || [],
      paymentStatus:     record.paymentStatus,
      paymentHistory:    record.paymentHistory || [],
      settlementHistory: record.settlementHistory || [],
      refundHistory:     record.refundHistory   || [],
      voidedBy:          record.voidedBy   || null,
      voidedAt:          record.voidedAtIso || null,
      voidReason:        record.voidReason  || null,
    };
  }

  /**
   * getPrintLabel(invoiceNumber)
   *
   * Returns the current print label for a given invoice.
   * Used by print-helpers.js to stamp the bill.
   *
   * @param {string} invoiceNumber
   * @returns {string}  e.g. 'PRINT #1' or 'REPRINT #3'
   */
  function getPrintLabel(invoiceNumber) {
    var record = _loadRecord(invoiceNumber);
    if (!record) return 'PRINT #1';
    return record.printLabel || _printLabel(record.printCount || 1);
  }

  /**
   * getInvoiceNumber(orderId)
   *
   * Returns the invoice number for a given orderId.
   * Shortcut used by print-helpers.js to stamp the bill.
   *
   * @param {string} orderId
   * @returns {string|null}
   */
  function getInvoiceNumber(orderId) {
    var record = _lookupByOrderId(orderId);
    return record ? record.invoiceNumber : null;
  }

  // ─── Diagnostics ─────────────────────────────────────────────────────────

  // ═══════════════════════════════════════════════════════════════════════════
  //  Phase 7H.2 — New public API
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * restoreSequence()
   *
   * Crash-safe sequence recovery.
   * Scans all tf_inv_* records and resets tf_inv_seq to the highest seq found.
   * Should be called once on app startup (e.g. inside DOMContentLoaded).
   *
   * Safe to call even when no invoices exist.
   *
   * @returns {number}  the restored (highest) sequence number
   */
  function restoreSequence() {
    var maxSeq = 0;
    var maxFy  = '';
    var keys   = Object.keys(_cache);
    for (var i = 0; i < keys.length; i++) {
      var r = _cache[keys[i]];
      if (r && typeof r.seq === 'number' && r.seq > maxSeq) {
        maxSeq = r.seq;
        maxFy  = r.financialYear || '';
      }
    }
    if (maxSeq > _memSeq) { _memSeq = maxSeq; _memFy = maxFy; }
        _emit('invoice:restored', { restoredSeq: maxSeq, financialYear: maxFy, ts: Date.now() });
    return maxSeq;
  }

  /**
   * reserveInvoice(ctx)
   *
   * Phase 7H.2 — Reserve an invoice number BEFORE the backend call.
   * Use when you need to stamp the invoice number on a print before
   * the server has confirmed the save (optimistic flow).
   *
   * ⚠ The reserved slot is PERMANENTLY consumed — even if the backend
   *   call later fails, the number will not be reused.  This preserves
   *   sequence integrity; gaps are acceptable.
   *
   * After backend success, call confirmReservation(reservationId, orderId).
   * After backend failure, call cancelReservation(reservationId).
   *
   * @param {object} ctx  — same shape as createInvoice ctx
   * @returns {object}    — { reservationId, invoiceNumber, printLabel } or null
   */
  // In-memory reservations map (no localStorage)
  var _reservations = {};  // { [reservationId]: reservation }

  function reserveInvoice(ctx) {
    var fy      = _getFinancialYear();
    var cashier = (ctx && ctx.cashier) || _getCurrentCashier();
    var now     = Date.now();

    return _nextInvoiceSeq(fy).then(function (seq) {
      var invNum = _formatInvoiceNumber(fy, seq);
      var resId  = 'RES-' + now + '-' + seq;

      var reservation = {
        reservationId: resId,
        invoiceNumber: invNum,
        financialYear: fy,
        seq:           seq,
        status:        'RESERVED',
        cashier:       cashier,
        table:         (ctx && ctx.table)     || '',
        total:         (ctx && ctx.total)     || 0,
        orderType:     (ctx && ctx.orderType) || '',
        createdAt:     now,
        createdAtIso:  new Date(now).toISOString(),
        confirmedAt:   null,
        orderId:       null,
      };

      _reservations[resId] = reservation;

            _emit('invoice:reserved', { reservationId: resId, invoiceNumber: invNum, financialYear: fy, seq: seq, cashier: cashier, ts: now });

      return { reservationId: resId, invoiceNumber: invNum, printLabel: 'PRINT #1' };
    });
  }

  /**
   * confirmReservation(reservationId, orderId, extraCtx)
   *
   * Converts a RESERVED slot into a full ACTIVE invoice record.
   * Call AFTER backend save succeeds.
   *
   * @param {string} reservationId
   * @param {string} orderId
   * @param {object} [extraCtx]  — optional additional fields (paymentMode, etc.)
   * @returns {object|null}  the final invoice record
   */
  function confirmReservation(reservationId, orderId, extraCtx) {
    if (!reservationId || !orderId) {
      _warn('confirmReservation() — missing reservationId or orderId');
      return null;
    }
    var res = _reservations[reservationId];
    if (!res) {
      _warn('confirmReservation() — reservation not found: ' + reservationId);
      return null;
    }

    var now     = Date.now();
    var cashier = (extraCtx && extraCtx.cashier) || res.cashier || _getCurrentCashier();

    var record = {
      orderId:        orderId,
      invoiceNumber:  res.invoiceNumber,
      financialYear:  res.financialYear,
      seq:            res.seq,
      status:         STATUS.ACTIVE,
      printCount:     1,
      printLabel:     'PRINT #1',
      printHistory:   [{ count: 1, label: 'PRINT #1', cashier: cashier, ts: now, tsIso: new Date(now).toISOString() }],
      table:          (extraCtx && extraCtx.table)       || res.table,
      total:          (extraCtx && extraCtx.total)       || res.total,
      orderType:      (extraCtx && extraCtx.orderType)   || res.orderType,
      paymentMode:    (extraCtx && extraCtx.paymentMode) || '',
      cashier:        cashier,
      restaurantId:   _rid(),
      createdAt:      res.createdAt,
      createdAtIso:   res.createdAtIso,
      confirmedAt:    now,
      confirmedAtIso: new Date(now).toISOString(),
      reservationId:  reservationId,
      paymentStatus:     'pending',
      paymentHistory:    [],
      settlementHistory: [],
      refundHistory:     [],
    };

    _saveRecord(record);
    delete _reservations[reservationId];

        _emit('invoice:created', { orderId: orderId, invoiceNumber: record.invoiceNumber, financialYear: res.financialYear, cashier: cashier, ts: now });
    _emit('invoice:printed',  { orderId: orderId, invoiceNumber: record.invoiceNumber, printCount: 1, printLabel: 'PRINT #1', cashier: cashier, ts: now });

    _log('✅ Reservation confirmed: ' + reservationId + ' → ' + record.invoiceNumber + ' ↔ ' + orderId);
    return record;
  }

  function cancelReservation(reservationId) {
    if (!reservationId) { _warn('cancelReservation() — missing reservationId'); return false; }
    var res = _reservations[reservationId];
    if (!res) { _warn('cancelReservation() — reservation not found: ' + reservationId); return false; }

    // Keep a cancelled stub in cache for audit
    var stub = Object.assign({}, res, {
      orderId:    'RESERVATION_CANCELLED',
      status:     STATUS.CANCELLED,
      voidReason: 'Reservation cancelled — backend save failed',
      cancelledAt: Date.now(),
    });
    _cache[res.invoiceNumber] = stub;
    delete _reservations[reservationId];

        return true;
  }

  /**
   * status()
   * Returns current engine diagnostics.
   */
  function status() {
    var total = 0, cancelled = 0, settled = 0;
    var keys  = Object.keys(_cache);
    for (var i = 0; i < keys.length; i++) {
      var r = _cache[keys[i]];
      if (!r) continue;
      total++;
      if (r.status === STATUS.CANCELLED) cancelled++;
      if (r.status === STATUS.SETTLED)   settled++;
    }
    return {
      phase:             '7H.DB',
      currentSeq:        _memSeq,
      financialYear:     _memFy,
      invoicePrefix:     _getInvoicePrefix(),
      sampleFormat:      _formatInvoiceNumber(_memFy || _getFinancialYear(), _memSeq || 1),
      totalInvoices:     total,
      activeInvoices:    total - cancelled - settled,
      settledInvoices:   settled,
      cancelledInvoices: cancelled,
      storage:           'mongodb+memory (no localStorage)',
    };
  }

  // ─── TF_EVENTS extension — register invoice events ───────────────────────
  //
  // Extend the existing TF_EVENTS registry so all consumers can reference
  // these constants without hardcoding strings.
  //
  // We check existence before writing to avoid overwriting if this file
  // is loaded twice.

  if (typeof TF_EVENTS !== 'undefined') {
    if (!TF_EVENTS.INVOICE_CREATED)          TF_EVENTS.INVOICE_CREATED          = 'invoice:created';
    if (!TF_EVENTS.INVOICE_PRINTED)          TF_EVENTS.INVOICE_PRINTED          = 'invoice:printed';
    if (!TF_EVENTS.INVOICE_REPRINTED)        TF_EVENTS.INVOICE_REPRINTED        = 'invoice:reprinted';
    if (!TF_EVENTS.INVOICE_VOIDED)           TF_EVENTS.INVOICE_VOIDED           = 'invoice:voided';
    if (!TF_EVENTS.INVOICE_LINKED)           TF_EVENTS.INVOICE_LINKED           = 'invoice:linked';
    // Phase 7H.2 — new events
    if (!TF_EVENTS.INVOICE_NUMBER_GENERATED) TF_EVENTS.INVOICE_NUMBER_GENERATED = 'invoice:number_generated';
    if (!TF_EVENTS.INVOICE_RESERVED)         TF_EVENTS.INVOICE_RESERVED         = 'invoice:reserved';
    if (!TF_EVENTS.INVOICE_RESTORED)         TF_EVENTS.INVOICE_RESTORED         = 'invoice:restored';
    _log('TF_EVENTS extended with invoice events (Phase 7H.2).');
  }

  // ─── Expose globally ─────────────────────────────────────────────────────

  global.InvoiceLifecycleManager = {
    _phase: '7H.DB',
    _cache: _cache,   // exposed for InvoiceLedgerManager.rebuildIndex()

    // Core lifecycle
    createInvoice:           createInvoice,
    recordReprint:           recordReprint,
    recordReprintByOrderId:  recordReprintByOrderId,
    voidInvoice:             voidInvoice,

    // Phase 7H.2 — Reservation API (optimistic pre-backend flow)
    reserveInvoice:          reserveInvoice,
    confirmReservation:      confirmReservation,
    cancelReservation:       cancelReservation,

    // Phase 7H.2 — Crash recovery
    restoreSequence:         restoreSequence,

    // Payment linkage
    linkPayment:  linkPayment,
    markSettled:  markSettled,

    // Lookup / search (dashboard ↔ invoice)
    findByInvoiceNumber: findByInvoiceNumber,
    findByOrderId:       findByOrderId,
    search:              search,

    // Print helpers (used by print-helpers.js)
    getPrintLabel:    getPrintLabel,
    getInvoiceNumber: getInvoiceNumber,

    // Audit
    getAuditTrail: getAuditTrail,

    // Diagnostics
    status: status,

    // Constants (read-only reference)
    STATUS: STATUS,

    // Phase 36 — Multi-tenant migration utility
    migrateFromGlobalKeys: migrateFromGlobalKeys,

    // Phase 7H.SERVER — Cross-device sync
    syncFromServer: syncFromServer,
  };

  // migrateFromGlobalKeys — no-op in DB-primary mode (kept for API compatibility)
  function migrateFromGlobalKeys() {
    _log('[MIGRATION] Skipped — system is now DB-primary. No localStorage migration needed.');
  }

  // ── Startup: sync from MongoDB as soon as restaurantId is available ──────
  if (typeof _tfWhenRestaurantReady === 'function') {
    _tfWhenRestaurantReady(function (rid) {
      _log('[TENANT READY] restaurantId available: ' + rid + ' — syncing invoices from MongoDB');
      setTimeout(function () {
        syncFromServer().then(function (count) {
          _log('[SERVER SYNC] Startup sync complete — ' + count + ' invoices loaded into memory.');
        }).catch(function (e) {
          _warn('[SERVER SYNC] Startup sync failed: ', e);
        });
      }, 300);
    });
  }

  // ── Restaurant switch — clear in-memory caches ───────────────────────────
  try {
    window.addEventListener('storage', function (evt) {
      if (evt.key === 'tf_restaurant_id' && evt.newValue) {
        _log('[TENANT SWITCH] Restaurant switched to: ' + evt.newValue + ' — clearing caches.');
        Object.keys(_cache).forEach(function(k) { delete _cache[k]; });
        Object.keys(_ordCache).forEach(function(k) { delete _ordCache[k]; });
        Object.keys(_reservations).forEach(function(k) { delete _reservations[k]; });
        Object.keys(_creationLock).forEach(function(k) { delete _creationLock[k]; });
        _memSeq = 0;
        _memFy  = '';
        syncFromServer();
      }
    });
  } catch (e) {}

  _log('✅ InvoiceLifecycleManager loaded — Phase 7H.DB (MongoDB primary, zero localStorage)');
  _log('   Layer 1 = Order ID  |  Layer 2 = Invoice Number  |  Layer 3 = Print Sequence');

}(window));


// ═══════════════════════════════════════════════════════════════════════════
//
//  INTEGRATION GUIDE — Phase 7H.2 (order-lifecycle-engine.js)
//  ─────────────────────────────────────────────────────────────────────────
//
//  In _printAndSaveCore() and kotAndPrint(), AFTER backend save succeeds
//  and BEFORE emitting order:saved, add ONE call:
//
//    // Phase 7H.1 — assign Layer 2 invoice number + Layer 3 print sequence
//    if (typeof InvoiceLifecycleManager !== 'undefined') {
//      var invRecord = InvoiceLifecycleManager.createInvoice({
//        orderId:    ctx.orderId,
//        table:      ctx.table,
//        total:      ctx.total,
//        cashier:    ctx.cashierName || undefined,
//        orderType:  ctx.isTakeaway ? 'takeaway' : 'dine-in',
//        paymentMode: ctx.payment || '',
//      });
//      // Attach invoice number to ctx so print-helpers can stamp it
//      if (invRecord) {
//        ctx.invoiceNumber = invRecord.invoiceNumber;
//        ctx.printLabel    = invRecord.printLabel;
//      }
//    }
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — print-helpers.js / generateThermalBill()
//  ─────────────────────────────────────────────────────────────────────────
//
//  In the bill header section, add:
//
//    var invoiceNum  = order.invoiceNumber  || '';
//    var orderId     = order.orderId        || order['order id'] || '';
//    var printLabel  = order.printLabel     || '';
//
//    // Fallback: look up via InvoiceLifecycleManager if not in ctx
//    if (!invoiceNum && orderId && typeof InvoiceLifecycleManager !== 'undefined') {
//      invoiceNum = InvoiceLifecycleManager.getInvoiceNumber(orderId) || '';
//      printLabel = InvoiceLifecycleManager.getPrintLabel(invoiceNum) || '';
//    }
//
//    // Print the three-layer header:
//    lines.push('Invoice No: ' + (invoiceNum || '-'));
//    lines.push('Order ID:   ' + (orderId    || '-'));
//    lines.push('Print:      ' + (printLabel || 'PRINT #1'));
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — counter.js (reprint button)
//  ─────────────────────────────────────────────────────────────────────────
//
//    // Replace any manual reprint bill call with:
//    if (typeof InvoiceLifecycleManager !== 'undefined') {
//      InvoiceLifecycleManager.recordReprintByOrderId(orderId, currentUserName);
//    }
//    // Then call existing printBill() / generateBill() as normal
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — dashboard.js (search)
//  ─────────────────────────────────────────────────────────────────────────
//
//    // In your search handler:
//    if (typeof InvoiceLifecycleManager !== 'undefined') {
//      var results = InvoiceLifecycleManager.search(searchQuery);
//      // results[].orderId, results[].invoiceNumber, results[].status …
//    }
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — Phase 7H.2: Startup crash recovery
//  ─────────────────────────────────────────────────────────────────────────
//
//  Call once in your app initialisation (DOMContentLoaded) AFTER the file
//  loads.  Safe to call even when no invoices exist yet.
//
//    document.addEventListener('DOMContentLoaded', function () {
//      if (typeof InvoiceLifecycleManager !== 'undefined') {
//        InvoiceLifecycleManager.restoreSequence();
//      }
//    });
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — Phase 7H.2: Optimistic reservation flow
//  (use when you must stamp invoice number BEFORE backend returns)
//  ─────────────────────────────────────────────────────────────────────────
//
//    // 1. Reserve BEFORE calling backend:
//    var res = InvoiceLifecycleManager.reserveInvoice({
//      table: ctx.table, total: ctx.total, orderType: ctx.orderType,
//    });
//    ctx.invoiceNumber = res.invoiceNumber;   // stamp on thermal print immediately
//
//    // 2a. Backend succeeds — confirm:
//    InvoiceLifecycleManager.confirmReservation(res.reservationId, ctx.orderId, ctx);
//
//    // 2b. Backend fails — cancel (seq slot consumed but not reused):
//    InvoiceLifecycleManager.cancelReservation(res.reservationId);
//
//  ─────────────────────────────────────────────────────────────────────────
//  INTEGRATION GUIDE — Phase 7H.2: Listen for new events
//  ─────────────────────────────────────────────────────────────────────────
//
//    eventBus.on('invoice:number_generated', function (data) {
//      // data.invoiceNumber, data.seq, data.financialYear, data.orderId
//      // Fires immediately when a sequence slot is assigned
//    });
//
//    eventBus.on('invoice:reserved', function (data) {
//      // data.reservationId, data.invoiceNumber
//      // Fires when reserveInvoice() creates a reservation
//    });
//
//    eventBus.on('invoice:restored', function (data) {
//      // data.restoredSeq, data.financialYear
//      // Fires after restoreSequence() completes on startup
//    });
//
// ═══════════════════════════════════════════════════════════════════════════

/* ── invoice-ledger-manager.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/invoice-ledger-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7H.4 — Enterprise Invoice Ledger System
//
//  WHAT THIS FILE IS:
//    Centralized admin-side invoice tracking panel.
//    Every finalized invoice generated inside POS permanently reflects here.
//    This is NOT just report history — it is a FULL INVOICE LIFECYCLE TRACKING SYSTEM.
//
//  RESPONSIBILITIES:
//    ✅ Invoice storage (indexes all finalized invoices)
//    ✅ Invoice indexing (fast lookup by invoice no, order id, mobile, cashier, table)
//    ✅ Invoice search (realtime, multi-field, no reload)
//    ✅ Audit linkage (print history, reprint tracking, cashier activity)
//    ✅ Payment linkage (pending → paid → partial → refunded)
//    ✅ Print linkage (PRINT #1, REPRINT #2, timestamps, cashier)
//    ✅ Dashboard ↔ invoice linkage
//    ✅ Fraud detection foundation (excessive reprints, suspicious activity)
//
//  EVENT PIPELINE (via existing eventBus — zero new infra):
//    Listens:
//      invoice:created              → ledger:invoice_added
//      invoice:reprinted            → ledger:reprint_updated
//      invoice:voided               → ledger:invoice_voided
//      invoice:linked               → ledger:payment_updated
//      order:completed (OLE)        → ledger:payment_updated
//      order:cancelled  (OLE)       → ledger:invoice_voided
//      bill:saved       (bill)      → ledger:invoice_added  (fallback)
//
//    Emits:
//      ledger:invoice_added
//      ledger:invoice_updated
//      ledger:payment_updated
//      ledger:reprint_updated
//      ledger:invoice_voided
//
//  STORAGE KEY:
//    tf_ledger_index  — JSON array of all ledger entry summaries (for fast list rendering)
//    (Full records remain in InvoiceLifecycleManager's tf_inv_* keys)
//
//  DUPLICATE PREVENTION:
//    ✅ invoiceNumber used as unique key — idempotent upsert
//    ✅ In-memory index map for O(1) dedup
//    ✅ eventBus listeners registered only once (guard flag)
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/billing-config-manager.js
//    3. shared/invoice-lifecycle-manager.js
//    4. shared/invoice-ledger-manager.js   ← this file
//    5. settings.js / dashboard.js
//
//  PUBLIC API:
//    InvoiceLedgerManager.addOrUpdate(record)         → void
//    InvoiceLedgerManager.getAll()                    → LedgerEntry[]
//    InvoiceLedgerManager.search(query, filters)      → LedgerEntry[]
//    InvoiceLedgerManager.findByInvoiceNo(no)         → LedgerEntry | null
//    InvoiceLedgerManager.findByOrderId(id)           → LedgerEntry | null
//    InvoiceLedgerManager.getSummaryStats()           → { total, paid, unpaid, reprints, fraud }
//    InvoiceLedgerManager.rebuildIndex()              → void (crash recovery)
//    InvoiceLedgerManager.status()                    → diagnostic object
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.InvoiceLedgerManager && global.InvoiceLedgerManager._phase === '7H.11') {
        return;
  }

  // ─── Constants ────────────────────────────────────────────────────────────

  // Phase 36 FIX: ledger key is tenant-scoped.
  // _rid() now tries ALL possible storage locations so it NEVER falls back
  // to 'DEFAULT' when the user is actually logged in.
  function _rid() {
    try {
      // 1. Prefer getRestaurantId() from auth.js (checks tf_restaurant_id + user object)
      if (typeof getRestaurantId === 'function') {
        var id = getRestaurantId();
        if (id) return id;
      }
    } catch (e) {}
    try {
      // 2. Direct localStorage read — covers timing edge cases
      var direct = localStorage.getItem('tf_restaurant_id');
      if (direct) return direct;
    } catch (e) {}
    try {
      // 3. Parse from user object in localStorage
      var userRaw = localStorage.getItem('tf_user');
      if (userRaw) {
        var u = JSON.parse(userRaw);
        if (u && (u.restaurant_id || u.restaurantId)) {
          return u.restaurant_id || u.restaurantId;
        }
      }
    } catch (e) {}
    // Last resort — return 'DEFAULT' so app doesn't crash, but log a warning
        return 'DEFAULT';
  }

  // _INV_PREFIX — FIX: This function was missing in invoice-ledger-manager.js
  var REPRINT_ALERT_THRESHOLD = 3;   // reprints >= this → fraud flag

  // Supported invoice status values
  var INVOICE_STATUS = {
    DRAFT:         'draft',
    PRINTED_ONLY:  'printed_only',
    SAVED:         'saved',
    PAID:          'paid',
    PARTIAL:       'partial',
    REFUNDED:      'refunded',
    CANCELLED:     'cancelled',
    VOIDED:        'voided',
  };

  // ─── In-memory index (invoiceNumber → index position) ────────────────────
  var _indexMap  = {};   // { invoiceNumber: arrayIndex }
  var _entries   = [];   // LedgerEntry[]
  var _initDone  = false;

  // ─── Logging ──────────────────────────────────────────────────────────────

  function _log(msg, data) {
    }

  function _warn(msg, data) {
    }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('emit failed for ' + event, e); }
    }
  }

  // ─── Persistence ──────────────────────────────────────────────────────────

  // ─── In-memory only — no localStorage ────────────────────────────────────
  // All data comes from MongoDB via InvoiceLifecycleManager.syncFromServer()
  // which calls rebuildFromList() below.

  function _persist() {
    // No-op. Ledger is pure in-memory; MongoDB is the source of truth.
    // rebuildFromList() reloads from server on startup.
  }

  function _loadFromStorage() {
    // No localStorage reads. Return empty array; rebuildFromList() fills us.
    return [];
  }

  // ─── Build in-memory index map ────────────────────────────────────────────

  function _rebuildMap() {
    _indexMap = {};
    for (var i = 0; i < _entries.length; i++) {
      if (_entries[i] && _entries[i].invoiceNumber) {
        _indexMap[_entries[i].invoiceNumber] = i;
      }
    }
  }

  // ─── Initialise ───────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _entries = _loadFromStorage();
    _rebuildMap();
    _log('✅ Ledger index loaded — ' + _entries.length + ' entries (rid: ' + _rid() + ').');

    _registerEventListeners();
  }

  // ─── Tenant-aware reinit ──────────────────────────────────────────────────
  // Called by _tfWhenRestaurantReady when restaurantId becomes available.
  // If _rid() returned DEFAULT during first _init(), we reload from the
  // correct scoped key and run migration.
  function _reinitForTenant(rid) {
    _log('[TENANT REINIT] restaurantId now available: ' + rid + ' — clearing ledger for fresh sync');
    _entries  = [];
    _indexMap = {};
    _initDone = false;
    _init();

    // ── Race-condition fix ────────────────────────────────────────────────
    // InvoiceLifecycleManager.syncFromServer() uses a 300ms setTimeout before
    // fetching from MongoDB and calling InvoiceLedgerManager.rebuildFromList().
    // If we call rebuildIndex() (from _init) before that fetch completes,
    // ILM._cache is still empty → ledger shows 0 entries.
    //
    // Solution: after the ILM 300ms delay (+100ms safety margin), ask ILM
    // to trigger a fresh rebuildFromList if _entries is still empty.
    setTimeout(function () {
      if (_entries.length === 0) {
        _log('[TENANT REINIT] Ledger still empty after ILM sync window — requesting re-sync from ILM.');
        if (typeof InvoiceLifecycleManager !== 'undefined' &&
            typeof InvoiceLifecycleManager.syncFromServer === 'function') {
          InvoiceLifecycleManager.syncFromServer().then(function (count) {
            _log('[TENANT REINIT] Re-sync complete — ' + count + ' invoices loaded.');
          });
        } else {
          // Fallback: rebuild from whatever ILM cache has now
          rebuildIndex();
        }
      }
    }, 500);  // 300ms ILM delay + 200ms safety margin
  }

  // ─── Normalized customer name resolver ────────────────────────────────────
  //  Supports ALL runtime shapes that counter.js / billing engine may produce:
  //    order.customerName | order.customer?.name | order.customerInfo?.name
  //    ctx.customerName   | ctx.customer?.name
  //  Falls back to 'Walk-in Customer' only when every path is empty/null.

  function _resolveCustomerName(record, extra) {
    extra = extra || {};
    return (
      (record.customerName)                                          ||
      (record.customer    && record.customer.name)                  ||
      (record.customerInfo && record.customerInfo.name)             ||
      (extra.customerName)                                          ||
      (extra.customer     && extra.customer.name)                   ||
      (extra.customerInfo && extra.customerInfo.name)               ||
      'Walk-in Customer'
    );
  }

  // ─── Build a LedgerEntry from an InvoiceLifecycleManager record ───────────

  function _buildEntry(record, extra) {
    extra = extra || {};
    var now = Date.now();

    // Derive invoiceStatus from record fields
    var invStatus = INVOICE_STATUS.SAVED;
    if (record.status === 'CANCELLED') {
      invStatus = INVOICE_STATUS.CANCELLED;
    } else if (record.paymentStatus === 'paid') {
      invStatus = INVOICE_STATUS.PAID;
    } else if (record.paymentStatus === 'partial') {
      invStatus = INVOICE_STATUS.PARTIAL;
    } else if (record.paymentStatus === 'refunded') {
      invStatus = INVOICE_STATUS.REFUNDED;
    } else if (record.paymentStatus === 'pending' && record.printCount === 1 && !record.orderId) {
      invStatus = INVOICE_STATUS.PRINTED_ONLY;
    }

    var lastReprint = null;
    if (record.printHistory && record.printHistory.length > 1) {
      var last = record.printHistory[record.printHistory.length - 1];
      lastReprint = last.tsIso || new Date(last.ts).toISOString();
    }

    var fraudFlag = (record.printCount || 0) >= REPRINT_ALERT_THRESHOLD;

    return {
      // ── Identifiers ──────────────────────────────────────────────────────
      invoiceNumber:  record.invoiceNumber   || '',
      orderId:        record.orderId         || extra.orderId || '',

      // ── Order info ───────────────────────────────────────────────────────
      orderType:      record.orderType       || extra.orderType || 'dine-in',
      customerName:   _resolveCustomerName(record, extra),
      mobileNumber:   record.mobileNumber    || extra.mobileNumber || '',
      table:          record.table           || extra.table || '',

      // ── Financials ───────────────────────────────────────────────────────
      amount:         record.total           || extra.amount || 0,
      paymentStatus:  record.paymentStatus   || 'pending',
      paymentMode:    record.paymentMode     || extra.paymentMode || '',

      // Phase 7H.10 — Payment lifecycle financial fields
      totalAmount:    record.totalAmount     || record.total || extra.amount || 0,
      paidAmount:     record.paidAmount      || 0,
      pendingAmount:  record.pendingAmount   !== undefined ? record.pendingAmount : (record.totalAmount || record.total || 0),
      paymentLifecycle: record.paymentLifecycle || null,   // full paymentLifecycle object

      // ── Staff ────────────────────────────────────────────────────────────
      // Phase 7H.6.A — Prefer richer cashier fields in this priority order:
      // record.cashierName → record.cashier → extra.cashierName → extra.cashier
      // Never fall back to 'Unknown' here — empty string lets the UI decide.
      cashier:        record.cashierName  || record.cashier  || extra.cashierName || extra.cashier || '',
      cashierName:    record.cashierName  || record.cashier  || extra.cashierName || extra.cashier || '',
      cashierRole:    record.cashierRole  || extra.cashierRole  || '',
      cashierEmail:   record.cashierEmail || extra.cashierEmail || '',
      cashierId:      record.cashierId    || extra.cashierId    || '',

      // ── Print audit ──────────────────────────────────────────────────────
      printCount:     record.printCount      || 1,
      printLabel:     record.printLabel      || 'PRINT #1',
      lastReprint:    lastReprint,
      printHistory:   record.printHistory    || [],
      fraudFlag:      fraudFlag,

      // ── Phase 7H.8 — Fraud Engine enrichment (populated by InvoiceFraudEngine) ──
      riskLevel:      record.riskLevel  || 'safe',         // 'safe' | 'suspicious' | 'high_risk'
      fraudFlags:     record.fraudFlags || [],             // array of rule objects: { rule, reason, ts }
      auditStatus:    record.auditStatus || 'clean',       // 'clean' | 'flagged' | 'blocked'
      printSource:    record.printSource || '',            // 'counter' | 'dashboard' | 'unknown'

      // ── Invoice status ────────────────────────────────────────────────────
      invoiceStatus:  extra.invoiceStatus    || invStatus,

      // ── Timestamps ───────────────────────────────────────────────────────
      createdAt:      record.createdAt       || extra.createdAt || now,
      createdAtIso:   record.createdAtIso    || new Date(record.createdAt || now).toISOString(),

      // ── Audit ────────────────────────────────────────────────────────────
      auditTrail:     record.auditTrail      || [],
      paymentHistory: record.paymentHistory  || [],
      settlementHistory: record.settlementHistory || [],
      refundHistory:  record.refundHistory   || [],
      voidReason:     record.voidReason      || '',
      voidedBy:       record.voidedBy        || '',
      voidedAtIso:    record.voidedAtIso     || '',

      // ── Meta ─────────────────────────────────────────────────────────────
      _updatedAt:     now,

      // ── Phase 36: Tenant isolation ───────────────────────────────────────
      // restaurantId is stamped on every entry at creation time.
      // Prefer the value already on the record (for migrations), then
      // read from the active session via getRestaurantId().
      restaurantId:   record.restaurantId    || extra.restaurantId || _rid(),
    };
  }

  // ─── Upsert a LedgerEntry (add or update) ────────────────────────────────

  function addOrUpdate(record, extra) {
    if (!record || !record.invoiceNumber) {
      _warn('addOrUpdate() — missing invoiceNumber, skipping.');
      return;
    }

    var entry   = _buildEntry(record, extra);
    var key     = entry.invoiceNumber;
    var existed = typeof _indexMap[key] === 'number';

    if (existed) {
      var idx = _indexMap[key];
      _entries[idx] = entry;
          } else {
      _indexMap[key] = _entries.length;
      _entries.push(entry);
            _emit('ledger:invoice_added', { invoiceNumber: key, entry: entry });
    }

    _persist();

    if (existed) {
      _emit('ledger:invoice_updated', { invoiceNumber: key, entry: entry });
    }
  }

  // ─── Get all entries (newest first) ──────────────────────────────────────

  function getAll() {
    var activeRid = _rid();
    var results = _entries.filter(function (e) {
      if (!e) return false;
      if (!e.restaurantId) return true;
      return e.restaurantId === activeRid;
    });
    return results.sort(function (a, b) { return b.createdAt - a.createdAt; });
  }

  // ─── Normalized paid-state helper (used by search, getSummaryStats, invoice:linked) ──
  //  Treats PAID, SETTLED, COMPLETED as equivalent paid states.
  //  The payment lifecycle engine writes 'settled' via linkPayment(); event
  //  listeners write 'paid'. Both must count toward paid count and revenue.

  function _isPaidStatus(status) {
    if (!status) return false;
    var s = String(status).toUpperCase();
    return s === 'PAID' || s === 'SETTLED' || s === 'COMPLETED';
  }

  // ─── Search & filter engine ───────────────────────────────────────────────
  //
  //  query   — free-text string (matches invoiceNumber, orderId, customerName,
  //             mobileNumber, cashier, table, amount, paymentMode)
  //  filters — {
  //    dateFrom:      ISO string
  //    dateTo:        ISO string
  //    cashier:       string
  //    paymentMode:   string
  //    invoiceStatus: string
  //    orderType:     string
  //    reprints:      boolean  (only show reprinted invoices)
  //    fraudOnly:     boolean  (only show fraud-flagged invoices)
  //  }

  function search(query, filters) {
    var q = (query || '').toLowerCase().trim();
    var f = filters || {};

    var from  = f.dateFrom ? new Date(f.dateFrom).getTime() : 0;
    var to    = f.dateTo   ? new Date(f.dateTo + 'T23:59:59').getTime() : Infinity;

    // Phase 36: always filter to the active restaurant — non-optional.
    var activeRid = _rid();

    var results = [];

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;

      // ── Tenant isolation (Phase 36 FIX) — MUST be first filter ──────────
      // Entries without restaurantId = legacy — always show.
      // Entries stamped DEFAULT = created before restaurantId was available — adopt them.
      // Entries with a different restaurantId = truly different tenant — skip.
      if (e.restaurantId) {
        if (e.restaurantId === 'DEFAULT' && activeRid && activeRid !== 'DEFAULT') {
          e.restaurantId = activeRid;  // adopt silently
        } else if (e.restaurantId !== activeRid) {
          continue;
        }
      }

      // ── Date range ─────────────────────────────────────────────────────
      if (e.createdAt < from || e.createdAt > to) continue;

      // ── Dropdown filters ───────────────────────────────────────────────
      if (f.cashier       && e.cashier.toLowerCase()       !== f.cashier.toLowerCase())       continue;
      if (f.paymentMode   && e.paymentMode.toLowerCase()   !== f.paymentMode.toLowerCase())   continue;
      if (f.invoiceStatus && e.invoiceStatus                !== f.invoiceStatus)               continue;
      if (f.orderType     && e.orderType.toLowerCase()     !== f.orderType.toLowerCase())     continue;
      if (f.reprints      && e.printCount < 2)                                                continue;
      if (f.fraudOnly     && !e.fraudFlag)                                                    continue;
      if (f.paid === true  && !_isPaidStatus(e.paymentStatus))   continue;
      if (f.paid === false &&  _isPaidStatus(e.paymentStatus))   continue;

      // ── Text search ────────────────────────────────────────────────────
      if (q) {
        var amtStr = String(e.amount || '');
        var haystack = [
          e.invoiceNumber,
          e.orderId,
          e.customerName,
          e.mobileNumber,
          e.cashier,
          e.table,
          amtStr,
          e.paymentMode,
        ].join(' ').toLowerCase();

        if (haystack.indexOf(q) === -1) continue;
      }

      results.push(e);
    }

    // Sort newest first
    return results.sort(function (a, b) { return b.createdAt - a.createdAt; });
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────

  function findByInvoiceNo(invoiceNumber) {
    if (!invoiceNumber) return null;
    var idx = _indexMap[invoiceNumber];
    return (typeof idx === 'number') ? _entries[idx] : null;
  }

  function findByOrderId(orderId) {
    if (!orderId) return null;
    for (var i = 0; i < _entries.length; i++) {
      if (_entries[i] && _entries[i].orderId === orderId) return _entries[i];
    }
    return null;
  }

  // ─── Summary stats (for header cards in ledger UI) ───────────────────────

  function getSummaryStats() {
    // Phase 36 FIX: filter to active restaurant — same guard as getAll() and search()
    var activeRid = _rid();
    var total    = 0;
    var paid     = 0;
    var unpaid   = 0;
    var reprints = 0;
    var fraud    = 0;
    var revenue  = 0;

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;
      // Tenant isolation FIX: adopt DEFAULT entries, skip truly foreign ones
      if (e.restaurantId) {
        if (e.restaurantId === 'DEFAULT' && activeRid && activeRid !== 'DEFAULT') {
          e.restaurantId = activeRid;
        } else if (e.restaurantId !== activeRid) {
          continue;
        }
      }
      total++;
      if (_isPaidStatus(e.paymentStatus))    { paid++; revenue += (e.paidAmount || e.amount || 0); }
      else                                     unpaid++;
      if (e.printCount > 1)                  reprints++;
      if (e.fraudFlag)                        fraud++;
    }

    return { total: total, paid: paid, unpaid: unpaid, reprints: reprints, fraud: fraud, revenue: revenue };
  }

  /**
   * rebuildFromList(list)
   * Called by InvoiceLifecycleManager.syncFromServer() with the full MongoDB list.
   * Replaces in-memory ledger entirely. No localStorage involved.
   */
  function rebuildFromList(list) {
    _entries  = [];
    _indexMap = {};
    if (!Array.isArray(list)) return;
    list.forEach(function (inv) {
      if (inv && inv.invoiceNumber) addOrUpdate(inv);
    });
    _log('rebuildFromList() — ' + _entries.length + ' entries loaded from server.');
  }

  /**
   * rebuildIndex()
   * Kept for API compatibility. Scans InvoiceLifecycleManager in-memory cache.
   */
  function rebuildIndex() {
    _entries  = [];
    _indexMap = {};
    if (typeof InvoiceLifecycleManager !== 'undefined' && InvoiceLifecycleManager._cache) {
      var keys = Object.keys(InvoiceLifecycleManager._cache);
      for (var i = 0; i < keys.length; i++) {
        var record = InvoiceLifecycleManager._cache[keys[i]];
        if (record && record.invoiceNumber) addOrUpdate(record);
      }
    }
    _log('rebuildIndex() — ' + _entries.length + ' entries rebuilt from ILM cache.');
    return _entries.length;
  }

  // ─── Status / diagnostic ──────────────────────────────────────────────────

  function status() {
    return {
      phase:       '7H.DB',
      entries:     _entries.length,
      indexKeys:   Object.keys(_indexMap).length,
      storage:     'in-memory (MongoDB primary)',
      stats:       getSummaryStats(),
      initialized: _initDone,
    };
  }

  // ─── Event listener registration ──────────────────────────────────────────
  //  Connects to the existing eventBus. Registers only once.

  var _listenersRegistered = false;

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined') {
      _warn('eventBus not available — will retry on DOMContentLoaded.');
      document.addEventListener('DOMContentLoaded', function () {
        _registerEventListeners();
      });
      return;
    }
    _listenersRegistered = true;

    // ── Phase 36.1: Restaurant switch detection ───────────────────────────
    // When the user switches from Restaurant A to Restaurant B (or logs in
    // fresh), tf_restaurant_id changes in localStorage.  We reload the ledger
    // from the new scoped key immediately so the UI never shows stale data.
    try {
      window.addEventListener('storage', function (evt) {
        if (evt.key === 'tf_restaurant_id' && evt.newValue && evt.newValue !== _rid()) {
          _log('[TENANT SWITCH] Restaurant changed to: ' + evt.newValue + ' — reloading ledger.');
          _initDone = false;   // allow _init() to re-run
          _entries  = [];
          _indexMap = {};
          _init();
        }
      });
    } catch (e) {}

    // ── invoice:created → add to ledger ───────────────────────────────────
    eventBus.on('invoice:created', function (data) {
            if (!data || !data.invoiceNumber) return;

      // Prefer full record from InvoiceLifecycleManager
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (!record) {
        // Build minimal record from event payload
        record = {
          invoiceNumber: data.invoiceNumber,
          orderId:       data.orderId        || '',
          customerName:  data.customerName   || (data.customer && data.customer.name) || (data.customerInfo && data.customerInfo.name) || '',
          mobileNumber:  data.mobileNumber   || (data.customer && data.customer.phone) || '',
          cashier:       data.cashier        || data.cashierName || '',
          cashierName:   data.cashierName    || data.cashier     || '',
          cashierRole:   data.cashierRole    || '',
          cashierEmail:  data.cashierEmail   || '',
          cashierId:     data.cashierId      || '',
          table:         data.table          || '',
          total:         data.total          || 0,
          orderType:     data.orderType      || 'dine-in',
          paymentMode:   data.paymentMode    || '',
          paymentStatus: 'pending',
          printCount:    1,
          printLabel:    'PRINT #1',
          printHistory:  [{ count: 1, label: 'PRINT #1', cashier: data.cashierName || data.cashier || '', ts: data.ts, tsIso: new Date(data.ts || Date.now()).toISOString() }],
          createdAt:     data.ts             || Date.now(),
          createdAtIso:  new Date(data.ts || Date.now()).toISOString(),
          status:        'ACTIVE',
        };
      }
      addOrUpdate(record);
    });

    // ── invoice:reprinted → update print count ─────────────────────────────
    eventBus.on('invoice:reprinted', function (data) {
                  if (!data || !data.invoiceNumber) return;

      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) {
        _warn('Reprint received for unknown invoice: ' + data.invoiceNumber);
        return;
      }

      // Fetch latest from InvoiceLifecycleManager if available
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) {
        addOrUpdate(record);
        // Phase 7H.3.A: always explicitly emit ledger:reprint_updated for UI refresh
        _emit('ledger:reprint_updated', { invoiceNumber: data.invoiceNumber, entry: findByInvoiceNo(data.invoiceNumber) });
      } else {
        // Patch in-memory entry directly
        entry.printCount  = data.printCount  || (entry.printCount + 1);
        entry.printLabel  = data.printLabel  || ('REPRINT #' + entry.printCount);
        entry.fraudFlag   = entry.printCount >= REPRINT_ALERT_THRESHOLD;
        var reprintTs     = data.ts || Date.now();
        entry.lastReprint = new Date(reprintTs).toISOString();
        entry.printHistory.push({
          count:   entry.printCount,
          label:   entry.printLabel,
          cashier: data.cashier || '',
          ts:      reprintTs,
          tsIso:   new Date(reprintTs).toISOString(),
        });
        entry._updatedAt = Date.now();
        _persist();
        _emit('ledger:reprint_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
      }

      if (entry.fraudFlag) {
              }
    });

    // ── invoice:print_count_updated (Phase 7H.3.A new event — safety net) ──
    // This fires alongside invoice:reprinted. We guard against double-update
    // using a timestamp debounce on the entry's _updatedAt field.
    eventBus.on('invoice:print_count_updated', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;
      // If ledger was already updated within the last 500ms (by invoice:reprinted
      // handler above), skip to avoid duplicate persist/emit.
      if (entry._updatedAt && (Date.now() - entry._updatedAt) < 500) return;
            var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) addOrUpdate(record);
    });

    // ── invoice:voided → mark cancelled ───────────────────────────────────
    eventBus.on('invoice:voided', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry.paymentStatus = 'cancelled';
      entry.voidReason    = data.reason  || '';
      entry.voidedBy      = data.cashier || '';
      entry.voidedAtIso   = new Date(data.ts || Date.now()).toISOString();
      entry._updatedAt    = Date.now();

      _persist();
            _emit('ledger:invoice_voided', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── invoice:linked (payment linked) → update payment info ─────────────
    eventBus.on('invoice:linked', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      if (data.paymentMode)   entry.paymentMode   = data.paymentMode;
      if (data.paymentStatus) entry.paymentStatus = data.paymentStatus;
      if (_isPaidStatus(data.paymentStatus)) entry.invoiceStatus = INVOICE_STATUS.PAID;
      entry._updatedAt = Date.now();

      _persist();
            _emit('ledger:payment_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── order:completed → mark paid ────────────────────────────────────────
    eventBus.on('order:completed', function (data) {
      if (!data || !data.orderId) return;
      var entry = findByOrderId(data.orderId);
      if (!entry) return;

      entry.paymentStatus  = 'paid';
      entry.invoiceStatus  = INVOICE_STATUS.PAID;
      if (data.paymentMode) entry.paymentMode = data.paymentMode;
      entry._updatedAt = Date.now();

      _persist();
            _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── order:cancelled → mark cancelled ───────────────────────────────────
    eventBus.on('order:cancelled', function (data) {
      if (!data || !data.orderId) return;
      var entry = findByOrderId(data.orderId);
      if (!entry) return;

      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry.paymentStatus = 'cancelled';
      entry._updatedAt    = Date.now();

      _persist();
      _emit('ledger:invoice_voided', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── payment:success (Phase 7H.10) → mark ledger entry PAID with full lifecycle ──
    // FIX A (Phase 29 Ledger Bug): Also listen on 'PAYMENT_SUCCESS' (uppercase, legacy event
    // emitted by counter.js confirmSettlement for takeaway). Previously only 'payment:success'
    // (lowercase with colon) was handled — causing takeaway invoices to stay PENDING forever.
    function _applyPaidToEntry(entry, data) {
      var lc = data.paymentLifecycle;
      entry.paymentStatus   = 'paid';
      entry.invoiceStatus   = INVOICE_STATUS.PAID;
      entry.paidAmount      = lc ? lc.paidAmount    : (data.paidAmount || data.amount || 0);
      entry.pendingAmount   = lc ? lc.pendingAmount : 0;
      entry.totalAmount     = lc ? lc.totalAmount   : (data.totalAmount || data.amount || entry.amount || 0);
      entry.settledBy       = (lc && lc.settledBy)  || data.settledBy   || '';
      entry.settledAt       = (lc && lc.settledAt)  || data.ts          || Date.now();
      entry.paymentLifecycle = lc || null;
      if (data.payments && data.payments.length > 1) {
        entry.paymentMode = 'split';
      } else if (data.payments && data.payments[0]) {
        entry.paymentMode = data.payments[0].method || entry.paymentMode;
      } else if (data.paymentMethod) {
        entry.paymentMode = data.paymentMethod;
      }
      entry._updatedAt = Date.now();
      _persist();

      // ── FIX: Persist paymentStatus to MongoDB via InvoiceLifecycleManager ──
      // _persist() is a no-op (in-memory only). Without this call, MongoDB invoice
      // record's paymentStatus stays 'pending' forever → ledger shows 'pending'
      // after every page reload (rebuildFromList re-fetches from MongoDB).
      // PaymentLifecycleEngine does not exist, so we call linkPayment() directly here.
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status:    'paid',
            mode:      entry.paymentMode   || '',
            amount:    entry.paidAmount    || 0,
            settledBy: entry.settledBy     || '',
            reference: (data.paymentLifecycle && data.paymentLifecycle.reference) || data.reference || '',
          });
        } catch (e) {
                  }
      }
      // ── END FIX ─────────────────────────────────────────────────────────────

            _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    }

    function _handlePaymentSuccess(data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);

      // ── FIX C (Takeaway Timing Race) ─────────────────────────────────────
      // payment:success may arrive BEFORE invoice:created has been processed
      // (printAndSave is async). Retry up to 8 times x 250ms = 2 seconds total.
      if (!entry) {
        var _retryCount = data._retryCount || 0;
        if (_retryCount < 8) {
                    var _retryData = Object.assign({}, data, { _retryCount: _retryCount + 1 });
          setTimeout(function () { _handlePaymentSuccess(_retryData); }, 250);
        } else {
                  }
        return;
      }
      // ── END FIX C ─────────────────────────────────────────────────────────

      _applyPaidToEntry(entry, data);
    }

    eventBus.on('payment:success', _handlePaymentSuccess);
    // FIX A: PAYMENT_SUCCESS (uppercase) = legacy event from counter.js takeaway settlement
    eventBus.on('PAYMENT_SUCCESS', _handlePaymentSuccess);

    // ── payment:partial (Phase 7H.10) → mark ledger entry PARTIAL ────────
    eventBus.on('payment:partial', function (data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);
      if (!entry) return;
      var lc = data.paymentLifecycle;
      entry.paymentStatus  = 'partial';
      entry.invoiceStatus  = INVOICE_STATUS.PARTIAL;
      entry.paidAmount     = lc ? lc.paidAmount    : (data.paidAmount    || 0);
      entry.pendingAmount  = lc ? lc.pendingAmount : (data.pendingAmount || 0);
      entry.totalAmount    = lc ? lc.totalAmount   : (data.totalAmount   || entry.amount || 0);
      entry.paymentLifecycle = lc || null;
      entry._updatedAt     = Date.now();
      _persist();
      // FIX: Persist partial status to MongoDB
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status: 'partial',
            mode:   entry.paymentMode || '',
            amount: entry.paidAmount  || 0,
          });
        } catch (e) {
                  }
      }
            _emit('ledger:payment_updated', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── payment:refunded (Phase 7H.10) → mark ledger entry REFUNDED ───────
    eventBus.on('payment:refunded', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;
      entry.paymentStatus  = 'refunded';
      entry.invoiceStatus  = INVOICE_STATUS.REFUNDED;
      entry.refundedAt     = data.ts || Date.now();
      entry.refundReason   = data.reason || '';
      entry._updatedAt     = Date.now();
      _persist();
      // FIX: Persist refunded status to MongoDB
      if (data.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(data.invoiceNumber, {
            status: 'refunded',
            mode:   entry.paymentMode || '',
            amount: 0,
          });
        } catch (e) {
                  }
      }
            _emit('ledger:payment_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── payment:cancelled (Phase 7H.10) → mark ledger entry CANCELLED ─────
    eventBus.on('payment:cancelled', function (data) {
      if (!data) return;
      var invNo = data.invoiceNumber;
      var entry = invNo ? findByInvoiceNo(invNo) : (data.orderId ? findByOrderId(data.orderId) : null);
      if (!entry) return;
      entry.paymentStatus = 'cancelled';
      entry.invoiceStatus = INVOICE_STATUS.CANCELLED;
      entry._updatedAt    = Date.now();
      _persist();
      // FIX: Persist cancelled status to MongoDB
      if (entry.invoiceNumber && typeof InvoiceLifecycleManager !== 'undefined') {
        try {
          InvoiceLifecycleManager.linkPayment(entry.invoiceNumber, {
            status: 'cancelled',
            mode:   entry.paymentMode || '',
            amount: 0,
          });
        } catch (e) {
                  }
      }
      _emit('ledger:invoice_voided', { invoiceNumber: entry.invoiceNumber, entry: entry });
    });

    // ── fraud:flagged (Phase 7H.8) → enrich entry with risk level + fraud flags ──
    eventBus.on('fraud:flagged', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.riskLevel   = data.riskLevel   || 'suspicious';
      entry.auditStatus = 'flagged';
      entry.fraudFlag   = true;

      // Append each new rule flag without duplicating
      var incoming = data.rules || [];
      if (!Array.isArray(entry.fraudFlags)) entry.fraudFlags = [];
      incoming.forEach(function (rule) {
        var exists = entry.fraudFlags.some(function (f) { return f.rule === rule.rule; });
        if (!exists) entry.fraudFlags.push(rule);
      });
      entry._updatedAt = Date.now();

      _persist();
            _emit('ledger:invoice_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── fraud:print_blocked (Phase 7H.8) → mark audit status ──────────────
    eventBus.on('fraud:print_blocked', function (data) {
      if (!data || !data.invoiceNumber) return;
      var entry = findByInvoiceNo(data.invoiceNumber);
      if (!entry) return;

      entry.auditStatus = 'blocked';
      if (!entry.fraudFlags) entry.fraudFlags = [];
      entry.fraudFlags.push({
        rule:   'PRINT_BLOCKED',
        reason: data.reason || 'Print blocked by fraud engine',
        ts:     data.ts     || Date.now(),
        tsIso:  new Date(data.ts || Date.now()).toISOString(),
      });
      entry._updatedAt = Date.now();

      _persist();
            _emit('ledger:invoice_updated', { invoiceNumber: data.invoiceNumber, entry: entry });
    });

    // ── bill:saved (fallback) ──────────────────────────────────────────────
    eventBus.on('bill:saved', function (data) {
      if (!data) return;
      // If InvoiceLifecycleManager already handled it via invoice:created,
      // addOrUpdate will be a no-op (same invoiceNumber → existing key updated).
      if (!data.invoiceNumber) return;
      var record = null;
      if (typeof InvoiceLifecycleManager !== 'undefined') {
        record = InvoiceLifecycleManager.findByInvoiceNumber(data.invoiceNumber);
      }
      if (record) addOrUpdate(record);
    });

    _log('✅ Event listeners registered on existing eventBus.');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.InvoiceLedgerManager = {
    _phase: '7H.11',

    // Core
    addOrUpdate:      addOrUpdate,
    getAll:           getAll,

    // Search
    search:           search,

    // Lookups
    findByInvoiceNo:  findByInvoiceNo,
    findByOrderId:    findByOrderId,

    // Stats
    getSummaryStats:  getSummaryStats,

    // Recovery
    rebuildIndex:     rebuildIndex,
    rebuildFromList:  rebuildFromList,

    // Diagnostics
    status:           status,

    // Constants
    INVOICE_STATUS:   INVOICE_STATUS,
    REPRINT_ALERT_THRESHOLD: REPRINT_ALERT_THRESHOLD,

    // Phase 36 — Multi-tenant migration utility
    migrateFromGlobalLedger: migrateFromGlobalLedger,
  };

  // ── Extend TF_EVENTS with ledger events ──────────────────────────────────
  if (typeof TF_EVENTS !== 'undefined') {
    TF_EVENTS.LEDGER_INVOICE_ADDED    = 'ledger:invoice_added';
    TF_EVENTS.LEDGER_INVOICE_UPDATED  = 'ledger:invoice_updated';
    TF_EVENTS.LEDGER_PAYMENT_UPDATED  = 'ledger:payment_updated';
    TF_EVENTS.LEDGER_REPRINT_UPDATED  = 'ledger:reprint_updated';
    TF_EVENTS.LEDGER_INVOICE_VOIDED   = 'ledger:invoice_voided';
    _log('TF_EVENTS extended with ledger events (Phase 7H.8).');
  }

  // migrateFromGlobalLedger — no-op in DB-primary mode (kept for API compatibility)
  function migrateFromGlobalLedger() {
    _log('[LEDGER MIGRATION] Skipped — system is now DB-primary. Ledger is in-memory only.');
  }

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  // _init() sets up event listeners. Data comes via rebuildFromList() called
  // by InvoiceLifecycleManager.syncFromServer() on startup.
  _init();

  // Also register tenant-ready callback for restaurant-switch support
  if (typeof _tfWhenRestaurantReady === 'function') {
    _tfWhenRestaurantReady(function (rid) {
      _reinitForTenant(rid);
    });
  }

  _log('✅ InvoiceLedgerManager loaded — DB-primary, in-memory only, zero localStorage.');

}(window));

/* ── global-order-search-manager.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/global-order-search-manager.js — TableFlow / NextGenAutomations POS
//  Phase 7H.5 — Global Order Search Engine
//
//  WHAT THIS FILE IS:
//    Enterprise-grade centralized search runtime connected to:
//      ✅ Dashboard (primary search bar)
//      ✅ Invoice Ledger (secondary search access)
//      ✅ Order Lifecycle Engine (live index updates)
//      ✅ Payment Runtime (payment status / mode search)
//      ✅ Customer Runtime (name / mobile search)
//
//  ARCHITECTURE:
//    ┌─────────────────────────────────────────────────────────────┐
//    │   SETTINGS → BILLING   (Configuration Layer)                │
//    │   ADMIN → BILLING → INVOICE LEDGER   (Audit Layer)         │
//    │   DASHBOARD   (Live Ops + Global Search Layer)   ← THIS    │
//    └─────────────────────────────────────────────────────────────┘
//
//  SEARCH CAPABILITIES:
//    ✅ Order ID (exact + partial)
//    ✅ Invoice No (prefix + exact)
//    ✅ Customer Name (partial)
//    ✅ Mobile Number (partial)
//    ✅ Table (exact)
//    ✅ Cashier (partial)
//    ✅ Amount (numeric)
//    ✅ Date / Date Range
//    ✅ Payment Mode
//    ✅ Payment Status
//
//  INDEXING STRATEGY:
//    Dual-source index:
//      1. InvoiceLedgerManager   → finalized invoices (localStorage tf_ledger_index)
//      2. window.allOrders / orderMap → live API orders (dashboard runtime)
//    Index is rebuilt on demand + updated on every lifecycle event.
//    O(1) invoice/order lookup via hash maps.
//    Full-text search via in-memory array scan (lightweight, Electron-safe).
//
//  EVENT PIPELINE (uses existing eventBus — zero new infra):
//    Listens:
//      ledger:invoice_added     → re-index single entry
//      ledger:invoice_updated   → re-index single entry
//      ledger:payment_updated   → re-index single entry
//      ledger:reprint_updated   → re-index single entry
//      ledger:invoice_voided    → re-index single entry
//      order:saved              → re-index after PRINT & SAVE
//      order:completed          → re-index after settlement
//      order:cancelled          → re-index after void
//      bill:reprinted           → re-index after reprint
//
//    Emits:
//      search:index_updated     → dashboard refresh
//      search:query_executed    → debug / analytics
//      search:invoice_found     → single invoice lookup resolved
//      search:order_found       → single order lookup resolved
//
//  DUPLICATE PREVENTION:
//    ✅ Single global instance guard (_phase = '7H.5')
//    ✅ eventBus listeners registered only once
//    ✅ In-memory dedup via invoiceNumber + orderId maps
//
//  PUBLIC API:
//    GlobalOrderSearchManager.search(query, filters)     → SearchResult[]
//    GlobalOrderSearchManager.findByInvoiceNo(no)        → SearchResult | null
//    GlobalOrderSearchManager.findByOrderId(id)          → SearchResult | null
//    GlobalOrderSearchManager.rebuildIndex()             → void
//    GlobalOrderSearchManager.ingestLedgerEntry(entry)   → void
//    GlobalOrderSearchManager.ingestOrder(order)         → void
//    GlobalOrderSearchManager.status()                   → DiagnosticObject
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/invoice-ledger-manager.js
//    3. shared/global-order-search-manager.js   ← this file
//    4. dashboard.js
//
//  PERFORMANCE RULES:
//    ✅ No full-table scans on hot path (hash map lookups)
//    ✅ Full-text scan only on query (in-memory, no DOM)
//    ✅ Debounced index rebuild after bulk events
//    ✅ Electron-safe (no Worker, no WebSocket, no canvas)
//    ✅ Zero memory leaks — no retained DOM references
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.GlobalOrderSearchManager && global.GlobalOrderSearchManager._phase === '7H.5') {
        return;
  }

  // ─── Logging helpers ──────────────────────────────────────────────────────

  function _log(msg, data) {
    }

  function _warn(msg, data) {
    }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('emit failed for ' + event, e); }
    }
  }

  // ─── Internal index ───────────────────────────────────────────────────────
  //  _entries   — unified SearchResult[]
  //  _invMap    — { invoiceNumber → index }   O(1) lookup
  //  _orderMap  — { orderId → index }          O(1) lookup

  var _entries  = [];
  var _invMap   = {};
  var _orderMap = {};
  var _initDone = false;
  var _rebuildTimer = null;

  // ─── SearchResult shape ───────────────────────────────────────────────────

  /**
   * Build a unified SearchResult from a LedgerEntry (from InvoiceLedgerManager).
   * @param {object} e  LedgerEntry
   * @returns {SearchResult}
   */
  function _fromLedger(e) {
    return {
      // ── Identifiers ──────────────────────────────────────────────────────
      invoiceNumber:  e.invoiceNumber  || '',
      orderId:        e.orderId        || '',

      // ── Customer ─────────────────────────────────────────────────────────
      customerName:   e.customerName   || '',
      mobileNumber:   e.mobileNumber   || '',

      // ── Order info ────────────────────────────────────────────────────────
      orderType:      e.orderType      || '',
      table:          e.table          || '',
      cashier:        e.cashier        || '',

      // ── Financials ────────────────────────────────────────────────────────
      amount:         e.amount         || 0,
      paymentStatus:  e.paymentStatus  || 'pending',
      paymentMode:    e.paymentMode    || '',
      invoiceStatus:  e.invoiceStatus  || '',

      // ── Print audit ───────────────────────────────────────────────────────
      printCount:     e.printCount     || 1,
      printLabel:     e.printLabel     || 'PRINT #1',
      fraudFlag:      e.fraudFlag      || false,
      lastReprint:    e.lastReprint    || null,
      printHistory:   e.printHistory   || [],

      // ── Settlement / audit ────────────────────────────────────────────────
      settlementHistory: e.settlementHistory || [],
      auditTrail:     e.auditTrail     || [],
      paymentHistory: e.paymentHistory || [],
      refundHistory:  e.refundHistory  || [],

      // ── Timestamps ───────────────────────────────────────────────────────
      createdAt:      e.createdAt      || 0,
      createdAtIso:   e.createdAtIso   || '',

      // ── Source ────────────────────────────────────────────────────────────
      _source:        'ledger',
    };
  }

  /**
   * Build a unified SearchResult from a raw API order (window.allOrders entry).
   * @param {object} o  Raw order object from API
   * @returns {SearchResult}
   */
  function _fromApiOrder(o) {
    var orderId  = (o['order id'] || o['order_id'] || o.orderId || '').toString().trim();
    var ts = o['order_time'] || o['order time'] || o.created_at || o.createdAt || 0;
    var createdAt = ts ? (new Date(ts.toString().replace(/^="|"$/g,'').trim())).getTime() : 0;
    if (isNaN(createdAt)) createdAt = 0;

    var total = parseFloat(o['total_bill'] || o['total bill'] || o.total || 0) || 0;
    var payStatus = (o['payment status'] || o.paymentStatus || 'pending').trim().toLowerCase();

    return {
      invoiceNumber:  o.invoiceNumber  || o['invoice_no'] || o['invoice no'] || '',
      orderId:        orderId,
      customerName:   o.name           || o.customerName  || '',
      mobileNumber:   (o.contact       || o.mobileNumber  || o.phone || '').toString(),
      orderType:      (o['order_type'] || o.orderType || 'dine-in').toLowerCase(),
      table:          (o['table number'] || o.table || '').toString(),
      cashier:        o.cashier || o.cashierName || '',
      amount:         total,
      paymentStatus:  payStatus,
      paymentMode:    (o['payment method'] || o.paymentMode || '').toLowerCase(),
      invoiceStatus:  payStatus === 'paid' ? 'paid' : 'saved',
      printCount:     parseInt(o.printCount || 0, 10),
      printLabel:     o.printLabel || '',
      fraudFlag:      false,
      lastReprint:    null,
      printHistory:   [],
      settlementHistory: [],
      auditTrail:     [],
      paymentHistory: [],
      refundHistory:  [],
      createdAt:      createdAt,
      createdAtIso:   createdAt ? new Date(createdAt).toISOString() : '',
      _source:        'api',
      _raw:           o,
    };
  }

  // ─── Upsert single entry ──────────────────────────────────────────────────

  function _upsert(result) {
    if (!result) return;
    var invKey   = result.invoiceNumber;
    var orderKey = result.orderId;

    // Prefer ledger entries over API entries (ledger has more data)
    if (invKey) {
      var existing = (typeof _invMap[invKey] === 'number') ? _entries[_invMap[invKey]] : null;
      if (existing && existing._source === 'ledger' && result._source === 'api') {
        // ledger entry wins — just patch missing fields
        if (!existing.orderId && orderKey) {
          existing.orderId = orderKey;
          _orderMap[orderKey] = _invMap[invKey];
        }
        return;
      }
      if (typeof _invMap[invKey] === 'number') {
        _entries[_invMap[invKey]] = result;
        if (orderKey) _orderMap[orderKey] = _invMap[invKey];
        return;
      }
      // New entry
      var idx = _entries.length;
      _entries.push(result);
      _invMap[invKey] = idx;
      if (orderKey) _orderMap[orderKey] = idx;
      return;
    }

    if (orderKey) {
      if (typeof _orderMap[orderKey] === 'number') {
        var ex2 = _entries[_orderMap[orderKey]];
        // Ledger entry wins
        if (ex2 && ex2._source === 'ledger' && result._source === 'api') return;
        _entries[_orderMap[orderKey]] = result;
        return;
      }
      var idx2 = _entries.length;
      _entries.push(result);
      _orderMap[orderKey] = idx2;
    }
  }

  // ─── Ingest helpers (public) ──────────────────────────────────────────────

  /**
   * Ingest a LedgerEntry from InvoiceLedgerManager.
   * @param {object} entry  LedgerEntry
   */
  function ingestLedgerEntry(entry) {
    if (!entry || !entry.invoiceNumber) return;
    _upsert(_fromLedger(entry));
      }

  /**
   * Ingest a raw API order object.
   * @param {object} order  Raw API order
   */
  function ingestOrder(order) {
    if (!order) return;
    var orderId = (order['order id'] || order['order_id'] || order.orderId || '').toString().trim();
    if (!orderId) return;
    _upsert(_fromApiOrder(order));
  }

  // ─── Rebuild index ────────────────────────────────────────────────────────

  /**
   * Full index rebuild from:
   *   1. InvoiceLedgerManager.getAll()  (finalized invoices)
   *   2. window.allOrders               (live dashboard orders)
   *
   * Debounced — safe to call rapidly after bulk events.
   * @param {boolean} [immediate=false]  skip debounce
   */
  function rebuildIndex(immediate) {
    if (!immediate) {
      if (_rebuildTimer) clearTimeout(_rebuildTimer);
      _rebuildTimer = setTimeout(function () { rebuildIndex(true); }, 200);
      return;
    }

    _log('rebuildIndex() — rebuilding from ledger + API orders…');

    _entries  = [];
    _invMap   = {};
    _orderMap = {};

    // 1. InvoiceLedgerManager
    if (typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.getAll === 'function') {
      var ledgerEntries = InvoiceLedgerManager.getAll();
      for (var i = 0; i < ledgerEntries.length; i++) {
        _upsert(_fromLedger(ledgerEntries[i]));
      }
      _log('Ledger entries indexed: ' + ledgerEntries.length);
    } else {
      _warn('InvoiceLedgerManager not available — ledger entries skipped.');
    }

    // 2. window.allOrders (live dashboard orders)
    if (Array.isArray(window.allOrders)) {
      var apiCount = 0;
      for (var j = 0; j < window.allOrders.length; j++) {
        _upsert(_fromApiOrder(window.allOrders[j]));
        apiCount++;
      }
      _log('API orders indexed: ' + apiCount);
    }

    // 3. window.orderMap (keyed by orderId)
    if (window.orderMap && typeof window.orderMap === 'object') {
      var keys = Object.keys(window.orderMap);
      for (var k = 0; k < keys.length; k++) {
        _upsert(_fromApiOrder(window.orderMap[keys[k]]));
      }
    }

    _log('Index ready — total entries: ' + _entries.length);
    _emit('search:index_updated', { total: _entries.length });
  }

  // ─── Search engine ────────────────────────────────────────────────────────

  /**
   * Execute a search against the unified index.
   *
   * @param {string} query   — free-text (matches invoiceNumber, orderId, customer,
   *                           mobile, table, cashier, amount, paymentMode)
   * @param {object} [filters] — {
   *   dateFrom:       ISO string (YYYY-MM-DD)
   *   dateTo:         ISO string (YYYY-MM-DD)
   *   cashier:        string
   *   paymentMode:    string
   *   invoiceStatus:  string
   *   orderType:      string
   *   paymentStatus:  string   ('paid' | 'pending')
   *   reprints:       boolean  (only reprinted)
   *   fraudOnly:      boolean  (only fraud-flagged)
   * }
   * @returns {SearchResult[]}  newest-first, max 200
   */
  function search(query, filters) {
    var q = (query || '').toLowerCase().trim();
    var f = filters || {};

    var from = f.dateFrom ? new Date(f.dateFrom).getTime()              : 0;
    var to   = f.dateTo   ? new Date(f.dateTo + 'T23:59:59').getTime()  : Infinity;

    var results = [];

    for (var i = 0; i < _entries.length; i++) {
      var e = _entries[i];
      if (!e) continue;

      // ── Date range ───────────────────────────────────────────────────────
      if (e.createdAt && (e.createdAt < from || e.createdAt > to)) continue;

      // ── Dropdown filters ─────────────────────────────────────────────────
      if (f.cashier       && (e.cashier || '').toLowerCase()       !== f.cashier.toLowerCase())       continue;
      if (f.paymentMode   && (e.paymentMode || '').toLowerCase()   !== f.paymentMode.toLowerCase())   continue;
      if (f.invoiceStatus && e.invoiceStatus                        !== f.invoiceStatus)               continue;
      if (f.orderType     && (e.orderType || '').toLowerCase()     !== f.orderType.toLowerCase())     continue;
      if (f.paymentStatus && e.paymentStatus                        !== f.paymentStatus)               continue;
      if (f.reprints      && e.printCount < 2)                                                        continue;
      if (f.fraudOnly     && !e.fraudFlag)                                                            continue;

      // ── Text search ──────────────────────────────────────────────────────
      if (q) {
        var haystack = [
          e.invoiceNumber,
          e.orderId,
          e.customerName,
          e.mobileNumber,
          e.cashier,
          e.table,
          String(e.amount || ''),
          e.paymentMode,
          e.orderType,
        ].join(' ').toLowerCase();

        if (haystack.indexOf(q) === -1) continue;
      }

      results.push(e);
    }

    // Sort newest first; cap at 200 for performance
    results.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    if (results.length > 200) results.length = 200;

    _emit('search:query_executed', { query: query, filters: f, hits: results.length });
    
    return results;
  }

  // ─── Direct lookups ───────────────────────────────────────────────────────

  /**
   * O(1) lookup by exact invoice number.
   * @param {string} invoiceNumber
   * @returns {SearchResult|null}
   */
  function findByInvoiceNo(invoiceNumber) {
    if (!invoiceNumber) return null;
    var idx = _invMap[invoiceNumber];
    var result = (typeof idx === 'number') ? _entries[idx] : null;

    // Also try InvoiceLedgerManager as authoritative fallback
    if (!result && typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.findByInvoiceNo === 'function') {
      var ledgerEntry = InvoiceLedgerManager.findByInvoiceNo(invoiceNumber);
      if (ledgerEntry) {
        ingestLedgerEntry(ledgerEntry);
        result = _entries[_invMap[invoiceNumber]];
      }
    }

    if (result) {
            _emit('search:invoice_found', { invoiceNumber: invoiceNumber, result: result });
    } else {
          }

    return result || null;
  }

  /**
   * O(1) lookup by exact order ID.
   * @param {string} orderId
   * @returns {SearchResult|null}
   */
  function findByOrderId(orderId) {
    if (!orderId) return null;
    var idx = _orderMap[orderId];
    var result = (typeof idx === 'number') ? _entries[idx] : null;

    // Fallback: InvoiceLedgerManager
    if (!result && typeof InvoiceLedgerManager !== 'undefined' && typeof InvoiceLedgerManager.findByOrderId === 'function') {
      var ledgerEntry = InvoiceLedgerManager.findByOrderId(orderId);
      if (ledgerEntry) {
        ingestLedgerEntry(ledgerEntry);
        result = _entries[_orderMap[orderId]];
      }
    }

    // Fallback: window.orderMap
    if (!result && window.orderMap && window.orderMap[orderId]) {
      ingestOrder(window.orderMap[orderId]);
      result = _entries[_orderMap[orderId]];
    }

    if (result) {
            _emit('search:order_found', { orderId: orderId, result: result });
    } else {
          }

    return result || null;
  }

  // ─── EventBus integration ─────────────────────────────────────────────────

  var _listenersRegistered = false;

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined' || typeof eventBus.on !== 'function') {
      _warn('eventBus not available — retrying in 500 ms…');
      setTimeout(_registerEventListeners, 500);
      return;
    }
    _listenersRegistered = true;

    var _handleLedgerChange = function (payload) {
      if (payload && payload.entry) {
        ingestLedgerEntry(payload.entry);
        _emit('search:index_updated', { invoiceNumber: payload.invoiceNumber });
      } else {
        rebuildIndex();
      }
    };

    // Ledger events
    eventBus.on('ledger:invoice_added',   _handleLedgerChange);
    eventBus.on('ledger:invoice_updated', _handleLedgerChange);
    eventBus.on('ledger:payment_updated', _handleLedgerChange);
    eventBus.on('ledger:reprint_updated', _handleLedgerChange);
    eventBus.on('ledger:invoice_voided',  _handleLedgerChange);

    // Order lifecycle events
    eventBus.on('order:saved',      function () { rebuildIndex(); });
    eventBus.on('order:completed',  function () { rebuildIndex(); });
    eventBus.on('order:cancelled',  function () { rebuildIndex(); });
    eventBus.on('bill:reprinted',   function () { rebuildIndex(); });

    _log('✅ EventBus listeners registered (Phase 7H.5).');
  }

  // ─── Diagnostic ──────────────────────────────────────────────────────────

  function status() {
    return {
      phase:         '7H.5',
      totalEntries:  _entries.length,
      invoiceKeys:   Object.keys(_invMap).length,
      orderKeys:     Object.keys(_orderMap).length,
      initDone:      _initDone,
      listenersReady: _listenersRegistered,
    };
  }

  // ─── Initialise ──────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _registerEventListeners();

    // Defer initial index build until DOM is ready (allOrders may not exist yet)
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { rebuildIndex(true); });
    } else {
      // DOMContentLoaded already fired — build after a short tick so
      // InvoiceLedgerManager has had a chance to hydrate its storage
      setTimeout(function () { rebuildIndex(true); }, 300);
    }

    _log('✅ GlobalOrderSearchManager initialized (Phase 7H.5).');
  }

  // ─── Expose globally ─────────────────────────────────────────────────────

  var GlobalOrderSearchManager = {
    _phase:             '7H.5',
    search:             search,
    findByInvoiceNo:    findByInvoiceNo,
    findByOrderId:      findByOrderId,
    rebuildIndex:       rebuildIndex,
    ingestLedgerEntry:  ingestLedgerEntry,
    ingestOrder:        ingestOrder,
    status:             status,
  };

  global.GlobalOrderSearchManager = GlobalOrderSearchManager;

  _init();

}(window));


/* ── order-invoice-link-engine.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/order-invoice-link-engine.js — TableFlow / NextGenAutomations POS
//  Phase 7H.7 — Invoice ↔ Dashboard Runtime Linking Engine
//
//  WHAT THIS FILE IS:
//    The CENTRAL ORDER ↔ INVOICE LINK ENGINE.
//    Maintains the authoritative bidirectional mapping:
//
//      orderId  ↔  invoiceNumber  ↔  dashboardRow  ↔  ledgerEntry  ↔  paymentRuntime
//
//    Every finalized invoice, payment update, reprint, or status change
//    instantly reflects in the dashboard, ledger, counter, and all consumers.
//
//  ARCHITECTURE:
//    This engine is a PURE SYNC COORDINATOR — zero UI, zero DOM, zero analytics.
//    It bridges existing systems:
//      ✅ InvoiceLifecycleManager  (invoice records + print sequence)
//      ✅ InvoiceLedgerManager     (admin ledger index)
//      ✅ GlobalOrderSearchManager (unified search index)
//      ✅ OrderLifecycleEngine     (order state machine)
//      ✅ eventBus                 (all cross-system events)
//
//  SINGLE SOURCE OF TRUTH RULE:
//    InvoiceLifecycleManager owns all invoice records.
//    This engine only reads from ILM and routes events — never duplicates storage.
//
//  LINK MAP (in-memory, reconstructed from ILM + ledger on init):
//    _linkMap[orderId] = {
//      orderId, invoiceNumber, invoiceId (alias invoiceNumber),
//      printCount, cashierName, paymentStatus, settlementStatus,
//      reprintHistory, finalizedTimestamp, dashboardLinked, ledgerLinked
//    }
//
//  EVENTS CONSUMED (from existing eventBus):
//    invoice:created              → link orderId ↔ invoiceNumber, notify dashboard
//    invoice:reprinted            → update printCount + reprintHistory, notify dashboard
//    invoice:print_count_updated  → safety-net sync for print count
//    invoice:voided               → mark cancelled in link map
//    invoice:linked               → update paymentStatus in link map
//    order:completed              → mark settlementStatus = settled
//    order:saved                  → ensure link map entry exists (fallback)
//    order:cancelled              → mark cancelled
//    bill:saved                   → fallback link creation if ILM missed it
//    PAYMENT_SUCCESS              → update paymentStatus in link map
//
//  EVENTS EMITTED (all via existing eventBus):
//    INVOICE_FINALIZED            → dashboard row should show Paid + Reprint + invoice state
//    INVOICE_REPRINT_SYNCED       → dashboard row + ledger updated after reprint
//    INVOICE_PAYMENT_SYNCED       → payment status reflected in dashboard + ledger
//    ORDER_INVOICE_LINKED         → bidirectional link established (orderId ↔ invoiceNumber)
//
//  DEBUG LOG PREFIXES:
//    [INVOICE LINK]   — invoice ↔ order mapping operations
//    [DASHBOARD LINK] — dashboard row sync notifications
//    [LEDGER LINK]    — ledger sync operations
//    [ORDER MAP]      — link map state changes
//    [REPRINT LINK]   — reprint tracking
//    [SYNC ENGINE]    — cross-system sync operations
//
//  DUPLICATE PREVENTION:
//    ✅ Single global instance guard (_phase = '7H.7')
//    ✅ eventBus listeners registered exactly once
//    ✅ In-memory link map — O(1) lookup, no duplicate storage
//    ✅ All writes delegate to ILM / LedgerManager — never double-writes
//
//  REVENUE SAFETY:
//    ✅ This engine NEVER fires analytics, ORDER_CREATED, or PAYMENT_SUCCESS
//       on its own — it only READS those events and routes sync notifications.
//    ✅ Reprint sync NEVER creates new invoice numbers or revenue entries.
//
//  LOAD ORDER:
//    1. shared/eventbus.js
//    2. shared/billing-config-manager.js
//    3. shared/invoice-lifecycle-manager.js
//    4. shared/invoice-ledger-manager.js
//    5. shared/global-order-search-manager.js
//    6. shared/order-lifecycle-engine.js
//    7. shared/order-invoice-link-engine.js   ← this file
//    8. dashboard.js / counter.js
//
//  PUBLIC API:
//    OrderInvoiceLinkEngine.getLink(orderId)            → LinkEntry | null
//    OrderInvoiceLinkEngine.getLinkByInvoice(invoiceNo) → LinkEntry | null
//    OrderInvoiceLinkEngine.isFinalized(orderId)        → boolean
//    OrderInvoiceLinkEngine.getDashboardState(orderId)  → DashboardState object
//    OrderInvoiceLinkEngine.rebuildLinks()              → void (crash recovery)
//    OrderInvoiceLinkEngine.status()                    → DiagnosticObject
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard: prevent double-loading ────────────────────────────────────────
  if (global.OrderInvoiceLinkEngine && global.OrderInvoiceLinkEngine._phase === '7H.7') {
        return;
  }

  // ─── Internal link map ───────────────────────────────────────────────────
  //  _linkByOrder[orderId]         → LinkEntry
  //  _linkByInvoice[invoiceNumber] → orderId   (reverse index)

  var _linkByOrder   = {};   // orderId → LinkEntry
  var _linkByInvoice = {};   // invoiceNumber → orderId
  var _initDone      = false;
  var _listenersRegistered = false;

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(prefix, msg, data) {
    var full = '[' + prefix + '] ' + msg;
    }

  function _warn(prefix, msg, data) {
    var full = '[' + prefix + '] ' + msg;
    }

  // ─── EventBus bridge ─────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined' && typeof eventBus.emit === 'function') {
      try { eventBus.emit(event, payload || {}); }
      catch (e) { _warn('SYNC ENGINE', 'emit failed for ' + event, e); }
    }
  }

  // ─── Build a LinkEntry from an ILM record ────────────────────────────────

  function _buildLinkEntry(record) {
    if (!record || !record.orderId || !record.invoiceNumber) return null;

    var reprintHistory = [];
    if (record.printHistory && record.printHistory.length > 1) {
      // All entries after the first are reprints
      reprintHistory = record.printHistory.slice(1).map(function (p) {
        return {
          count:    p.count,
          label:    p.label,
          cashier:  p.cashier || '',
          ts:       p.ts,
          tsIso:    p.tsIso  || new Date(p.ts).toISOString(),
        };
      });
    }

    return {
      orderId:            record.orderId,
      invoiceNumber:      record.invoiceNumber,
      invoiceId:          record.invoiceNumber,          // alias per spec
      printCount:         record.printCount     || 1,
      printLabel:         record.printLabel     || 'PRINT #1',
      cashierName:        record.cashierName    || record.cashier || '',
      paymentStatus:      record.paymentStatus  || 'pending',
      settlementStatus:   record.status         === 'SETTLED' ? 'settled' : 'pending',
      reprintHistory:     reprintHistory,
      finalizedTimestamp: record.createdAt      || 0,
      finalizedAtIso:     record.createdAtIso   || '',
      status:             record.status         || 'ACTIVE',
      table:              record.table          || '',
      total:              record.total          || 0,
      orderType:          record.orderType      || '',
      paymentMode:        record.paymentMode    || '',
      dashboardLinked:    true,
      ledgerLinked:       true,
      _updatedAt:         Date.now(),
    };
  }

  // ─── Upsert a LinkEntry ───────────────────────────────────────────────────

  function _upsert(record, source) {
    if (!record || !record.orderId || !record.invoiceNumber) return null;

    var entry = _buildLinkEntry(record);
    if (!entry) return null;

    var existed = !!_linkByOrder[record.orderId];
    _linkByOrder[record.orderId]          = entry;
    _linkByInvoice[record.invoiceNumber]  = record.orderId;

    if (!existed) {
      _log('ORDER MAP', 'Link established: orderId=' + record.orderId + ' ↔ invoice=' + record.invoiceNumber + ' (source=' + (source || 'unknown') + ')');
      _log('INVOICE LINK', 'orderId=' + record.orderId + '\ninvoice=' + record.invoiceNumber);
    }

    return entry;
  }

  // ─── Resolve ILM record for an orderId ───────────────────────────────────

  function _resolveILMRecord(orderId) {
    if (typeof InvoiceLifecycleManager === 'undefined') return null;
    try { return InvoiceLifecycleManager.findByOrderId(orderId) || null; }
    catch (e) { return null; }
  }

  function _resolveILMRecordByInvoice(invoiceNumber) {
    if (typeof InvoiceLifecycleManager === 'undefined') return null;
    try { return InvoiceLifecycleManager.findByInvoiceNumber(invoiceNumber) || null; }
    catch (e) { return null; }
  }

  // ─── PUBLIC: getLink(orderId) ─────────────────────────────────────────────

  /**
   * Returns the LinkEntry for a given orderId.
   * Performs a live ILM fallback if not in the in-memory map.
   * @param {string} orderId
   * @returns {LinkEntry|null}
   */
  function getLink(orderId) {
    if (!orderId) return null;

    // Fast path — in-memory map
    if (_linkByOrder[orderId]) return _linkByOrder[orderId];

    // Fallback — try ILM
    var record = _resolveILMRecord(orderId);
    if (record) return _upsert(record, 'getLink-fallback');

    return null;
  }

  /**
   * Returns the LinkEntry for a given invoiceNumber.
   * @param {string} invoiceNumber
   * @returns {LinkEntry|null}
   */
  function getLinkByInvoice(invoiceNumber) {
    if (!invoiceNumber) return null;
    var orderId = _linkByInvoice[invoiceNumber];
    if (orderId) return _linkByOrder[orderId] || null;

    // Fallback — try ILM
    var record = _resolveILMRecordByInvoice(invoiceNumber);
    if (record) return _upsert(record, 'getLinkByInvoice-fallback');

    return null;
  }

  /**
   * Returns true if this orderId has been finalized (invoice created).
   * @param {string} orderId
   * @returns {boolean}
   */
  function isFinalized(orderId) {
    if (!orderId) return false;
    if (_linkByOrder[orderId]) return true;
    // Delegate to OrderLifecycleEngine for in-session check
    if (typeof OrderLifecycleEngine !== 'undefined' && typeof OrderLifecycleEngine.isFinalized === 'function') {
      return OrderLifecycleEngine.isFinalized(orderId);
    }
    return false;
  }

  /**
   * getDashboardState(orderId)
   *
   * Returns the full dashboard-display state for a finalized order.
   * Used by _populateDrawer() in dashboard.js to render the Invoice section.
   *
   * Returns null if the order is not yet finalized.
   *
   * @param {string} orderId
   * @returns {DashboardState|null}
   *   {
   *     invoiceNumber, printCount, printLabel, cashierName,
   *     paymentStatus, settlementStatus, reprintHistory,
   *     finalizedAtIso, fraudFlag, actions: ['reprint','viewInvoice','audit']
   *   }
   */
  function getDashboardState(orderId) {
    var link = getLink(orderId);
    if (!link) return null;

    var fraudFlag = link.printCount >= 3;   // matches InvoiceLedgerManager.REPRINT_ALERT_THRESHOLD

    var actions = [];
    if (link.printCount >= 1) {
      actions.push('reprint');
      actions.push('viewInvoice');
      actions.push('audit');
    }

    return {
      invoiceNumber:     link.invoiceNumber,
      printCount:        link.printCount,
      printLabel:        link.printLabel,
      cashierName:       link.cashierName,
      paymentStatus:     link.paymentStatus,
      settlementStatus:  link.settlementStatus,
      reprintHistory:    link.reprintHistory,
      finalizedAtIso:    link.finalizedAtIso,
      fraudFlag:         fraudFlag,
      actions:           actions,
    };
  }

  // ─── EVENT HANDLERS ───────────────────────────────────────────────────────

  /**
   * Handle invoice:created — link established for first time.
   * Emits INVOICE_FINALIZED so dashboard rows update immediately.
   */
  function _onInvoiceCreated(data) {
    if (!data || !data.invoiceNumber) return;

    _log('INVOICE LINK', 'invoice:created received — invoice=' + data.invoiceNumber + ' orderId=' + (data.orderId || '(none)'));

    // Fetch full record from ILM
    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    if (!record && data.orderId) record = _resolveILMRecord(data.orderId);

    if (!record) {
      // Build minimal record from event payload (ILM may not be ready yet)
      record = {
        orderId:       data.orderId       || '',
        invoiceNumber: data.invoiceNumber,
        cashierName:   data.cashierName   || data.cashier || '',
        cashier:       data.cashierName   || data.cashier || '',
        table:         data.table         || '',
        total:         data.total         || 0,
        printCount:    1,
        printLabel:    'PRINT #1',
        printHistory:  [{ count:1, label:'PRINT #1', cashier: data.cashierName || data.cashier || '', ts: data.ts || Date.now() }],
        createdAt:     data.ts            || Date.now(),
        createdAtIso:  new Date(data.ts   || Date.now()).toISOString(),
        paymentStatus: 'pending',
        status:        'ACTIVE',
      };
    }

    if (!record.orderId) {
      _warn('INVOICE LINK', 'invoice:created — cannot establish link without orderId (invoice=' + data.invoiceNumber + ')');
      return;
    }

    var entry = _upsert(record, 'invoice:created');
    if (!entry) return;

    // Emit INVOICE_FINALIZED — dashboard rows react to this
    _emit('INVOICE_FINALIZED', {
      orderId:       entry.orderId,
      invoiceNumber: entry.invoiceNumber,
      printCount:    entry.printCount,
      printLabel:    entry.printLabel,
      cashierName:   entry.cashierName,
      finalizedAtIso: entry.finalizedAtIso,
      _source:       'order-invoice-link-engine',
    });

    // Emit ORDER_INVOICE_LINKED for any other consumers
    _emit('ORDER_INVOICE_LINKED', {
      orderId:       entry.orderId,
      invoiceNumber: entry.invoiceNumber,
      _source:       'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'dashboard row synced — orderId=' + entry.orderId + ' invoice=' + entry.invoiceNumber);
    _log('LEDGER LINK', 'ledger entry linked — invoice=' + entry.invoiceNumber);
      }

  /**
   * Handle invoice:reprinted — update print count + reprint history.
   * Emits INVOICE_REPRINT_SYNCED so dashboard badge + ledger update.
   */
  function _onInvoiceReprinted(data) {
    if (!data || !data.invoiceNumber) return;

    _log('REPRINT LINK', 'invoice:reprinted received — invoice=' + data.invoiceNumber + ' printCount=' + data.printCount + ' cashier=' + (data.cashier || '?'));

    // Fetch latest from ILM
    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    var entry;

    if (record) {
      entry = _upsert(record, 'invoice:reprinted');
    } else {
      // Patch existing link entry directly
      var orderId = _linkByInvoice[data.invoiceNumber];
      if (orderId && _linkByOrder[orderId]) {
        entry = _linkByOrder[orderId];
        var count = data.printCount || (entry.printCount + 1);
        var label = data.printLabel || ('REPRINT #' + count);
        entry.printCount = count;
        entry.printLabel = label;
        entry.reprintHistory = entry.reprintHistory || [];
        entry.reprintHistory.push({
          count:   count,
          label:   label,
          cashier: data.cashier || '',
          ts:      data.ts      || Date.now(),
          tsIso:   new Date(data.ts || Date.now()).toISOString(),
        });
        entry._updatedAt = Date.now();
      }
    }

    if (!entry) {
      _warn('REPRINT LINK', 'No link entry found for invoice=' + data.invoiceNumber + ' — reprint sync skipped');
      return;
    }

    // Emit INVOICE_REPRINT_SYNCED — dashboard badge updates, ledger refreshes
    _emit('INVOICE_REPRINT_SYNCED', {
      orderId:       entry.orderId,
      invoiceNumber: data.invoiceNumber,
      printCount:    entry.printCount,
      printLabel:    entry.printLabel,
      cashier:       data.cashier || entry.cashierName,
      fraudFlag:     entry.printCount >= 3,
      _source:       'order-invoice-link-engine',
    });

    _log('REPRINT LINK', 'reprint sync complete — invoice=' + data.invoiceNumber + ' printCount=' + entry.printCount + ' orderId=' + entry.orderId);
    _log('DASHBOARD LINK', 'dashboard row synced after reprint — orderId=' + entry.orderId);
  }

  /**
   * Handle invoice:print_count_updated — safety net (fires alongside reprinted).
   * Skipped if entry was updated within the last 500ms (debounce against invoice:reprinted).
   */
  function _onPrintCountUpdated(data) {
    if (!data || !data.invoiceNumber || !data.printCount) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId) return;
    var entry = _linkByOrder[orderId];
    if (!entry) return;
    // Debounce: if already updated within 500ms, skip
    if (entry._updatedAt && (Date.now() - entry._updatedAt) < 500) return;

    var record = _resolveILMRecordByInvoice(data.invoiceNumber);
    if (record) _upsert(record, 'print_count_updated');
  }

  /**
   * Handle invoice:voided
   */
  function _onInvoiceVoided(data) {
    if (!data || !data.invoiceNumber) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId || !_linkByOrder[orderId]) return;
    var entry = _linkByOrder[orderId];
    entry.status         = 'CANCELLED';
    entry.paymentStatus  = 'cancelled';
    entry._updatedAt     = Date.now();
    _log('ORDER MAP', 'invoice voided — link status=CANCELLED | invoice=' + data.invoiceNumber);
  }

  /**
   * Handle invoice:linked (payment attached)
   */
  function _onInvoiceLinked(data) {
    if (!data || !data.invoiceNumber) return;
    var orderId = _linkByInvoice[data.invoiceNumber];
    if (!orderId || !_linkByOrder[orderId]) return;
    var entry = _linkByOrder[orderId];
    if (data.paymentStatus) entry.paymentStatus = data.paymentStatus;
    if (data.paymentMode)   entry.paymentMode   = data.paymentMode;
    entry._updatedAt = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:       orderId,
      invoiceNumber: data.invoiceNumber,
      paymentStatus: entry.paymentStatus,
      paymentMode:   entry.paymentMode,
      _source:       'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'payment sync — orderId=' + orderId + ' paymentStatus=' + entry.paymentStatus);
  }

  /**
   * Handle order:completed — mark settled
   */
  function _onOrderCompleted(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.settlementStatus = 'settled';
    entry.paymentStatus    = 'paid';
    entry._updatedAt       = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:          data.orderId,
      invoiceNumber:    entry.invoiceNumber,
      paymentStatus:    'paid',
      settlementStatus: 'settled',
      _source:          'order-invoice-link-engine',
    });

    _log('DASHBOARD LINK', 'order:completed — orderId=' + data.orderId + ' settlement=settled');
  }

  /**
   * Handle PAYMENT_SUCCESS — update paymentStatus in link map
   */
  function _onPaymentSuccess(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.paymentStatus = 'paid';
    entry._updatedAt    = Date.now();

    _emit('INVOICE_PAYMENT_SYNCED', {
      orderId:       data.orderId,
      invoiceNumber: entry.invoiceNumber,
      paymentStatus: 'paid',
      _source:       'order-invoice-link-engine',
    });
  }

  /**
   * Handle order:saved / bill:saved — ensure link map entry exists.
   * These are fallback handlers for cases where invoice:created may arrive
   * out of order (e.g., ILM event deferred).
   */
  function _onOrderSaved(data) {
    if (!data || !data.orderId) return;
    if (_linkByOrder[data.orderId]) return; // already linked
    // Try ILM
    var record = _resolveILMRecord(data.orderId);
    if (record && record.invoiceNumber) {
      _upsert(record, 'order:saved-fallback');
      _log('SYNC ENGINE', 'Fallback link created via order:saved for orderId=' + data.orderId);
    }
  }

  /**
   * Handle order:cancelled
   */
  function _onOrderCancelled(data) {
    if (!data || !data.orderId) return;
    var entry = _linkByOrder[data.orderId];
    if (!entry) return;
    entry.status = 'CANCELLED';
    entry._updatedAt = Date.now();
  }

  // ─── Register event listeners (once) ─────────────────────────────────────

  function _registerEventListeners() {
    if (_listenersRegistered) return;
    if (typeof eventBus === 'undefined' || typeof eventBus.on !== 'function') {
      _warn('SYNC ENGINE', 'eventBus not available — retrying in 400 ms');
      setTimeout(_registerEventListeners, 400);
      return;
    }
    _listenersRegistered = true;

    // Invoice lifecycle events (from InvoiceLifecycleManager)
    eventBus.on('invoice:created',              _onInvoiceCreated);
    eventBus.on('invoice:reprinted',            _onInvoiceReprinted);
    eventBus.on('invoice:print_count_updated',  _onPrintCountUpdated);
    eventBus.on('invoice:voided',               _onInvoiceVoided);
    eventBus.on('invoice:linked',               _onInvoiceLinked);

    // Order lifecycle events (from OrderLifecycleEngine)
    eventBus.on('order:saved',      _onOrderSaved);
    eventBus.on('order:completed',  _onOrderCompleted);
    eventBus.on('order:cancelled',  _onOrderCancelled);

    // bill:saved fallback (emitted by OLE printAndSave / kotAndPrint)
    eventBus.on('bill:saved', function (data) {
      if (data && data.orderId && data.invoiceNumber && !_linkByOrder[data.orderId]) {
        _onOrderSaved(data);
      }
    });

    // Payment events
    eventBus.on('PAYMENT_SUCCESS', _onPaymentSuccess);

    _log('SYNC ENGINE', '✅ EventBus listeners registered (Phase 7H.7).');
  }

  // ─── Rebuild link map from ILM + ledger (crash recovery) ─────────────────

  /**
   * Full rebuild from InvoiceLifecycleManager in-memory cache.
   * Safe to call on startup; also useful after crash/refresh.
   */
  function rebuildLinks() {
    _log('SYNC ENGINE', 'rebuildLinks() — scanning ILM in-memory cache…');
    var rebuilt = 0;

    // Scan InvoiceLifecycleManager in-memory cache (DB-primary — no localStorage)
    if (typeof InvoiceLifecycleManager !== 'undefined' && InvoiceLifecycleManager._cache) {
      var cacheKeys = Object.keys(InvoiceLifecycleManager._cache);
      for (var i = 0; i < cacheKeys.length; i++) {
        var record = InvoiceLifecycleManager._cache[cacheKeys[i]];
        if (record && record.orderId && record.invoiceNumber) {
          _upsert(record, 'rebuildLinks');
          rebuilt++;
        }
      }
    }

    _log('SYNC ENGINE', 'rebuildLinks() complete — ' + rebuilt + ' links rebuilt. Total in map: ' + Object.keys(_linkByOrder).length);
  }

  // ─── Extend TF_EVENTS with Phase 7H.7 events ─────────────────────────────

  function _extendTFEvents() {
    if (typeof TF_EVENTS === 'undefined') return;
    if (!TF_EVENTS.INVOICE_FINALIZED)       TF_EVENTS.INVOICE_FINALIZED       = 'INVOICE_FINALIZED';
    if (!TF_EVENTS.INVOICE_REPRINT_SYNCED)  TF_EVENTS.INVOICE_REPRINT_SYNCED  = 'INVOICE_REPRINT_SYNCED';
    if (!TF_EVENTS.INVOICE_PAYMENT_SYNCED)  TF_EVENTS.INVOICE_PAYMENT_SYNCED  = 'INVOICE_PAYMENT_SYNCED';
    if (!TF_EVENTS.ORDER_INVOICE_LINKED)    TF_EVENTS.ORDER_INVOICE_LINKED    = 'ORDER_INVOICE_LINKED';
    _log('SYNC ENGINE', 'TF_EVENTS extended with Phase 7H.7 link events.');
  }

  // ─── Diagnostics ──────────────────────────────────────────────────────────

  function status() {
    return {
      phase:              '7H.7',
      totalLinks:         Object.keys(_linkByOrder).length,
      invoiceIndex:       Object.keys(_linkByInvoice).length,
      listenersRegistered: _listenersRegistered,
      initialized:        _initDone,
    };
  }

  // ─── Init ─────────────────────────────────────────────────────────────────

  function _init() {
    if (_initDone) return;
    _initDone = true;

    _extendTFEvents();
    _registerEventListeners();

    // Defer initial rebuild until DOM ready (ILM may still be hydrating)
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        rebuildLinks();
      });
    } else {
      setTimeout(rebuildLinks, 150);
    }

    _log('SYNC ENGINE', '✅ OrderInvoiceLinkEngine Phase 7H.7 initialized.');
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.OrderInvoiceLinkEngine = {
    _phase: '7H.7',

    // Lookups
    getLink:           getLink,
    getLinkByInvoice:  getLinkByInvoice,

    // State queries
    isFinalized:       isFinalized,
    getDashboardState: getDashboardState,

    // Recovery
    rebuildLinks:      rebuildLinks,

    // Diagnostics
    status: status,
  };

  _init();

}(window));

/* ── payment-lifecycle-engine.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/order-lifecycle-engine.js — TableFlow Phase 7H.3.B
//  Enterprise Order Lifecycle Engine
//
//  ARCHITECTURE
//  ─────────────────────────────────────────────────────────────────────────
//  Replaces the monolithic placeOrder() = save + print + analytics + revenue
//  pattern with a state-machine-based lifecycle. UI buttons only trigger
//  lifecycle actions; all business logic lives here.
//
//  ORDER STATES
//  ─────────────────────────────────────────────────────────────────────────
//    draft          →  temporary active cart (items being added)
//    kot_sent       →  KOT dispatched to kitchen; bill not yet printed
//    printed_only   →  bill printed but order NOT saved/finalized
//                      ⚠ NEVER updates reports / revenue / intelligence
//    saved          →  order saved + bill printed (affects all analytics)
//    completed      →  payment settled
//    cancelled      →  voided / cleared without sale
//
//  BUTTON → LIFECYCLE MAP
//  ─────────────────────────────────────────────────────────────────────────
//    KOT            →  sendKOT()          state: kot_sent
//    PRINT ONLY     →  printOnly()        state: printed_only  ⚠ no analytics
//    PRINT & SAVE   →  printAndSave()     state: saved         ✓ full analytics
//    KOT & PRINT    →  kotAndPrint()      state: saved         ✓ full analytics + KOT
//    CLEAR          →  clearDraft()       state: cancelled (or no-op for empty)
//
//  CENTRAL BUSINESS RULE
//  ─────────────────────────────────────────────────────────────────────────
//    ONLY states [saved, completed] trigger:
//      • eventBus ORDER_CREATED / ORDER_UPDATED
//      • AnalyticsHooks.trackOrder()
//      • CartAnalyticsHooks.trackCartCheckout()
//    printed_only MUST NEVER affect reports, revenue, or intelligence.
//
//  EVENT PIPELINE
//  ─────────────────────────────────────────────────────────────────────────
//    order:draft           emitted by createDraft()
//    order:kot_sent        emitted by sendKOT() / kotAndPrint()
//    order:printed_only    emitted by printOnly()  (⚠ no analytics listeners)
//    order:saved           emitted by printAndSave() / kotAndPrint()
//    order:completed       emitted by completeOrder()
//    order:cancelled       emitted by cancelOrder() / clearDraft()
//
//  COMPATIBILITY
//  ─────────────────────────────────────────────────────────────────────────
//    • Uses existing eventBus — does NOT create a second event system
//    • Delegates all actual print calls to existing printKOT() / printBill() /
//      generateBill() helpers in counter.js / print-helpers.js
//    • Delegates session writes to TableSessionManager
//    • Delegates analytics to AnalyticsHooks / CartAnalyticsHooks (guarded)
//    • Does NOT touch split-bill, discount, or permission logic
//    • Electron-safe: no Node.js APIs, no ESM imports
//
//  FUTURE-READY HOOKS (stubs only — not implemented this phase)
//  ─────────────────────────────────────────────────────────────────────────
//    • Offline queue  →  _offlineQueue stub
//    • Autosave       →  _autosaveDraft stub
//    • Crash recovery →  restoreDraft() stub
//    • Cloud sync     →  _cloudSync stub
//
//  USAGE
//  ─────────────────────────────────────────────────────────────────────────
//    Load AFTER eventbus.js:
//      <script src="shared/eventbus.js"></script>
//      <script src="shared/order-lifecycle-engine.js"></script>
//
//    Counter buttons call:
//      OrderLifecycleEngine.sendKOT(ctx)
//      OrderLifecycleEngine.printOnly(ctx)
//      OrderLifecycleEngine.printAndSave(ctx)
//      OrderLifecycleEngine.kotAndPrint(ctx)
//      OrderLifecycleEngine.clearDraft(ctx)
//
//    ctx shape (built by counter.js _buildOrderContext()):
//      {
//        orderId:       string,
//        table:         string,
//        items:         CartItem[],
//        total:         number,
//        name:          string,
//        phone:         string,
//        payment:       string,
//        source:        string,
//        billNumber:    string,
//        isTakeaway:    boolean,
//        isEdit:        boolean,
//      }
//
//  FILES MODIFIED BY THIS PHASE
//  ─────────────────────────────────────────────────────────────────────────
//    NEW:  frontend/assets/js/shared/order-lifecycle-engine.js  (this file)
//    MOD:  frontend/counter/counter.html  — new button layout
//    MOD:  frontend/counter/counter.js    — button handlers call this engine
//
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── Valid lifecycle states ───────────────────────────────────────────────

  var STATES = {
    DRAFT:          'draft',
    KOT_SENT:       'kot_sent',
    PRINTED_ONLY:   'printed_only',
    SAVED:          'saved',
    COMPLETED:      'completed',
    CANCELLED:      'cancelled',
  };

  // States in which full analytics + revenue reporting should fire
  var ANALYTICS_STATES = [STATES.SAVED, STATES.COMPLETED];

  // ─── Internal order envelope ─────────────────────────────────────────────
  // Tracks the in-progress order state for the current counter session.
  // Reset on clearDraft() / completeOrder() / cancelOrder().

  var _currentState   = STATES.DRAFT;
  var _currentOrderId = null;
  var _stateHistory   = [];   // [{state, ts}] — for future crash recovery

  // ─── Phase 7H.3.B — Finalization flag ────────────────────────────────────
  // _finalizedOrderIds: Set of orderIds that have been fully finalized
  // (printAndSave / kotAndPrint completed). Counter is blocked from re-saving
  // these. Reprints can ONLY be triggered from Dashboard/Admin runtime.
  var _finalizedOrderIds = {};   // { [orderId]: { invoiceNumber, ts } }

  // ─── Logging ─────────────────────────────────────────────────────────────

  function _log(msg, data) {
    if (data !== undefined) {
          } else {
          }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
          } else {
          }
  }

  // ─── Phase 7H.3.B — Finalization helpers ─────────────────────────────────

  /**
   * _markFinalized(orderId, invoiceNumber)
   * Records an order as fully finalized. Counter will be blocked from
   * re-saving this orderId. Called after printAndSave / kotAndPrint succeed.
   */
  function _markFinalized(orderId, invoiceNumber) {
    if (!orderId) return;
    _finalizedOrderIds[orderId] = {
      invoiceNumber: invoiceNumber || '',
      ts: Date.now(),
    };
      }

  /**
   * _isFinalized(orderId)
   * Returns true if this orderId has already been finalized.
   * Counter must NOT re-save or re-create analytics for finalized orders.
   */
  function _isFinalized(orderId) {
    return !!(orderId && _finalizedOrderIds[orderId]);
  }

  /**
   * isFinalized(orderId)
   * Public read-only query — counter.js can call before any action.
   */
  function isFinalized(orderId) {
    return _isFinalized(orderId);
  }

  // ─── State machine ────────────────────────────────────────────────────────

  /**
   * Advance internal state and record history.
   * @param {string} newState  — one of STATES values
   * @param {string} orderId
   */
  function _setState(newState, orderId) {
    var prev = _currentState;
    _currentState   = newState;
    _currentOrderId = orderId || _currentOrderId;
    _stateHistory.push({ state: newState, ts: Date.now(), orderId: _currentOrderId });
    _log('State: ' + prev + ' → ' + newState + (orderId ? '  [' + orderId + ']' : ''));
  }

  // ─── Event bus helper ────────────────────────────────────────────────────

  /**
   * Emit a lifecycle event on eventBus (if available).
   * event:  string  e.g. 'order:saved'
   * payload: object
   */
  function _emit(event, payload) {
    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit(event, payload); } catch (e) { _warn('emit error for ' + event + ':', e); }
    }
  }

  // ─── Analytics dispatch — ONLY for saved/completed orders ────────────────

  /**
   * Fire AnalyticsHooks.trackOrder() and CartAnalyticsHooks.trackCartCheckout().
   * Called ONLY when state is SAVED or COMPLETED.
   * Never called for printed_only — prevents phantom revenue entries.
   */
  function _dispatchAnalytics(ctx) {
    var state = _currentState;
    if (ANALYTICS_STATES.indexOf(state) === -1) {
      _log('Analytics SKIPPED — state is "' + state + '" (not saved/completed)');
      return;
    }

    // Global ORDER_CREATED / ORDER_UPDATED for dashboard / broadcast sync
    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('ORDER_CREATED', {
          orderId: ctx.orderId,
          table:   ctx.table,
          total:   ctx.total,
          isEdit:  ctx.isEdit || false,
          _source: 'counter',
        });
        _log('→ emitted ORDER_CREATED (BroadcastSync will forward to dashboard)');
      } catch (e) { _warn('ORDER_CREATED emit error:', e); }
    }

    // AnalyticsHooks.trackOrder (dashboard intelligence)
    if (typeof AnalyticsHooks !== 'undefined') {
      try { AnalyticsHooks.trackOrder(ctx.items, ctx.orderId); } catch (e) {
        _warn('AnalyticsHooks.trackOrder error (non-critical):', e);
      }
    }

    // CartAnalyticsHooks.trackCartCheckout (cart analytics)
    if (typeof CartAnalyticsHooks !== 'undefined') {
      try { CartAnalyticsHooks.trackCartCheckout(ctx.items || [], ctx.orderId, ctx.table || null); } catch (e) {
        _warn('CartAnalyticsHooks.trackCartCheckout error (non-critical):', e);
      }
    }

    // 7G.SAVEFIX.2 — Emit PAYMENT_SUCCESS so Intelligence reports tab refreshes.
    // Intelligence listens to PAYMENT_SUCCESS for revenue/report refresh but NOT
    // ORDER_CREATED.  Emitting here (state-gated to saved/completed) closes that gap
    // without touching intelligence.js or creating a new event system.
    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('PAYMENT_SUCCESS', {
          orderId:  ctx.orderId,
          table:    ctx.table,
          total:    ctx.total,
          payments: ctx.payments || [],
          _source:  'counter',
        });
              } catch (e) { _warn('PAYMENT_SUCCESS (analytics dispatch) emit error:', e); }

      // Spec event pipeline — dashboard:updated, reports:updated, customer:updated
      try {
        eventBus.emit('dashboard:updated', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, _source: 'counter' });
              } catch (e) { _warn('dashboard:updated emit error:', e); }

      try {
        eventBus.emit('reports:updated', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, _source: 'counter' });
              } catch (e) { _warn('reports:updated emit error:', e); }

      try {
        eventBus.emit('customer:updated', {
          orderId:   ctx.orderId,
          table:     ctx.table,
          total:     ctx.total,
          phone:     ctx.phone     || null,
          name:      ctx.name      || null,
          _source:   'counter',
        });
              } catch (e) { _warn('customer:updated emit error:', e); }
    }
  }

  // ─── Backend save helper ─────────────────────────────────────────────────
  //
  // 7G.SAVEFIX.1 — Persists the order to the backend API.
  // Called from printAndSave() and kotAndPrint() BEFORE analytics fire.
  // Mirrors the save logic previously inside placeOrder().
  //
  // ctx shape (all fields provided by _buildOrderContext() in counter.js):
  //   orderId, billNumber, table, isTakeaway, name, phone, payment, source,
  //   items (billingItems), orderItems (structured), rawItems, total,
  //   isEdit, waiter, covers, seatSnapshot, notes
  //
  // Returns a Promise that resolves when the save is confirmed or queued.
  // Rejects on hard errors so the calling lifecycle method can surface them.

  function _saveOrderToBackend(ctx) {
    return new Promise(function (resolve, reject) {
      var base = (typeof tfApiBase === 'function') ? tfApiBase()
        : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
            ? 'http://localhost:3000' : window.location.origin);

      var token = (typeof getToken === 'function') ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');

      var headers = {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      };

      
      // ── EDIT path ────────────────────────────────────────────────────────
      if (ctx.isEdit && ctx.orderId) {
        fetch(base + '/api/orders/' + encodeURIComponent(ctx.orderId) + '/fields', {
          method: 'PATCH',
          headers: headers,
          body: JSON.stringify({
            customer:       ctx.name    || '',
            phone:          ctx.phone   || '',
            table:          ctx.table   || '',
            items:          ctx.items   || [],
            orderItems:     ctx.orderItems || ctx.items || [],
            amount:         ctx.total   || 0,
            payment_method: ctx.payment || 'Cash',
          }),
        })
        .then(function (res) {
          if (!res.ok) {
            return res.json().catch(function () { return {}; }).then(function (d) {
              throw new Error(d.message || ('HTTP ' + res.status));
            });
          }
                    return res.json().catch(function () { return {}; });
        })
        .then(function (data) { resolve({ ok: true, data: data, queued: false }); })
        .catch(function (err) { reject(err); });
        return;
      }

      // ── NEW ORDER path ────────────────────────────────────────────────────
      // ── Phase 7H.3.B: Duplicate save guard ───────────────────────────────
      // If this orderId is already finalized (in-memory check), skip backend
      // POST entirely — the record already exists. This prevents the
      // "Order ID already exists" backend error on duplicate save attempts.
      if (_isFinalized(ctx.orderId)) {
                resolve({ ok: true, queued: false, skipped: true, reason: 'already_finalized' });
        return;
      }

      // PHASE 29: If ctx.status / ctx.paymentStatus are explicitly set (e.g. Takeaway
      // Settle & Print flow where order is Paid from creation), honour them.
      // Otherwise fall back to legacy 'Pending' / 'Unpaid' defaults.
      var _payloadStatus        = ctx.status        || 'Pending';
      var _payloadPaymentStatus = ctx.paymentStatus || 'Unpaid';

      var payload = {
        order_id:       ctx.orderId,
        customer:       ctx.name    || '',
        phone:          ctx.phone   || '',
        table:          ctx.table   || 'Takeaway',
        items:          ctx.items   || [],
        orderItems:     ctx.orderItems || ctx.items || [],
        amount:         ctx.total   || 0,
        payment_method: ctx.payment || 'Cash',
        paymentStatus:  _payloadPaymentStatus,
        source:         ctx.source  || 'counter',
        status:         _payloadStatus,
        // ── CANONICAL BILLING SNAPSHOT — Phase 37 ──────────────────────────
        // Persisted so dashboard reprint can use saved totals verbatim.
        // Counter is single source of truth; dashboard never recalculates.
        billingSnapshot: {
          baseSubtotal:  typeof ctx.baseSubtotal === 'number'  ? ctx.baseSubtotal  : 0,
          modifierTotal: typeof ctx.modifierTotal === 'number' ? ctx.modifierTotal : 0,
          taxTotal:      typeof ctx.taxTotal === 'number'      ? ctx.taxTotal      : 0,
          discountAmt:   typeof ctx.discountAmt === 'number'   ? ctx.discountAmt   : 0,
          discountType:  ctx.discountType  || '',
          discountValue: typeof ctx.discountValue === 'number' ? ctx.discountValue : 0,
          roundOffDiff:  typeof ctx.roundOffDiff === 'number'  ? ctx.roundOffDiff  : 0,
          roundOffRule:  ctx.roundOffRule  || 'none',
          grandTotal:    typeof ctx.grandTotal === 'number'    ? ctx.grandTotal    : (ctx.total || 0),
          paymentMode:   ctx.payment       || '',
        },
      };
      
      // Delegate to TFOfflineQueue if available (handles offline resilience)
      if (typeof TFOfflineQueue !== 'undefined') {
        var result;
        try {
          result = TFOfflineQueue.tryPlaceOrder(payload);
        } catch (e) {
          _warn('_saveOrderToBackend: TFOfflineQueue.tryPlaceOrder threw:', e);
          result = null;
        }
        if (result && typeof result.then === 'function') {
          result
            .then(function (r) {
              if (r && r.queued) {
                _log('[SAVE MIGRATION] Order queued offline — orderId=' + ctx.orderId);
                resolve({ ok: true, queued: true });
              } else if (!r || !r.ok) {
                reject(new Error((r && r.error) || 'Order submission failed'));
              } else {
                                resolve({ ok: true, queued: false });
              }
            })
            .catch(function (err) { reject(err); });
          return;
        }
      }

      // Direct fetch fallback
      fetch(base + '/api/orders', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
      })
      .then(function (res) {
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (d) {
            // ── Phase 7H.3.B: Handle duplicate orderId gracefully ────────────
            // HTTP 409 Conflict or message containing "already exists" means the
            // order was already saved on a previous attempt. Treat as success so
            // the print + analytics pipeline can continue without crashing.
            var msg = d.message || '';
            if (res.status === 409 || msg.toLowerCase().indexOf('already exists') !== -1) {
                            return { _duplicate: true };
            }
            throw new Error(msg || ('HTTP ' + res.status));
          });
        }
                return res.json().catch(function () { return {}; });
      })
      .then(function (data) { resolve({ ok: true, data: data, queued: false }); })
      .catch(function (err) { reject(err); });
    });
  }

  // ─── Print helpers ───────────────────────────────────────────────────────

  /**
   * Dispatch a KOT print. Delegates to existing printKOT() in print-helpers.
   * @param {object} ctx  order context
   */
  function _doPrintKOT(ctx) {
    if (typeof PRINT_ENABLED === 'undefined' || !PRINT_ENABLED) {
      _log('KOT print skipped — PRINT_ENABLED is false/undefined');
      return;
    }
    if (typeof printKOT !== 'function') {
      _warn('printKOT() not found — KOT not printed');
      return;
    }
    try {
      printKOT(
        { 'order id': ctx.orderId, 'table number': ctx.table, food: ctx.items },
        null
      );
      _log('KOT printed for order ' + ctx.orderId);
    } catch (e) { _warn('printKOT error:', e); }
  }

  /**
   * Dispatch a bill print. Delegates to generateBill() / printBill() chain.
   * Returns a Promise that resolves when printing is done (or rejects on error).
   * @param {object} ctx      order context
   * @param {Element} [btn]   button element to restore on async completion
   */
  function _doPrintBill(ctx, btn) {
    return new Promise(function (resolve, reject) {
      if (typeof PRINT_ENABLED === 'undefined' || !PRINT_ENABLED) {
        _log('Bill print skipped — PRINT_ENABLED is false/undefined');
        return resolve({ printed: false });
      }

      // ── Phase 7H.3.B: ORDER ID FIX ───────────────────────────────────────
      // orderId  = the permanent ORD-XXXXXXXXXX identifier (never changes)
      // billNumber = the internal session print label (e.g. BILL-XXXXXX)
      // invoiceNumber = the finalized customer-facing number (e.g. BILL-2025-26-0027)
      // These are THREE distinct identities — NEVER merge them.
      
      // [PRINT USING CANONICAL SNAPSHOT] — pass ALL authoritative billing fields from ctx.
      // ctx is built by _buildOrderContext() which reads from window.currentOrder snapshot.
      // Without these fields generateBill() falls back to its own GST recalculation
      // which diverges from the counter UI total.
      var orderForBill = {
        orderId:       ctx.orderId,                                    // permanent Order ID (ORD-...)
        billNumber:    ctx.billNumber    || ctx.orderId,               // session print label
        invoiceNumber: ctx.invoiceNumber || ctx.billNumber || '',      // finalized invoice number
        printLabel:    ctx.printLabel    || '',                        // PRINT #1 / REPRINT #N
        name:          ctx.name    || '',
        phone:         ctx.phone   || '',
        payment:       ctx.payment || 'Cash',
        table:         ctx.table   || 'Takeaway',
        items:         ctx.items   || [],
        // [CANONICAL BILLING SNAPSHOT] — all totals from window.currentOrder via _buildOrderContext
        total:         ctx.grandTotal    || ctx.total    || 0,
        baseSubtotal:  ctx.baseSubtotal  || 0,
        modifierTotal: ctx.modifierTotal || 0,
        taxTotal:      ctx.taxTotal      || 0,
        grandTotal:    ctx.grandTotal    || ctx.total    || 0,
        roundOffDiff:  ctx.roundOffDiff  || 0,
        roundedTotal:  ctx.roundedTotal  || ctx.grandTotal || ctx.total || 0,
        exactTotal:    ctx.exactTotal    || ctx.grandTotal || ctx.total || 0,
        roundOffRule:  ctx.roundOffRule  || 'none',
        // [CHARGES FIX] — carry charges from ctx (_buildOrderContext reads from _takeawayCharges / TSM)
        chargesTotal:  typeof ctx.chargesTotal === 'number' ? ctx.chargesTotal : 0,
        chargesList:   Array.isArray(ctx.chargesList) ? ctx.chargesList : [],
      };

      try {
        if (typeof generateBill === 'function') {
          var result = generateBill(orderForBill, btn || null);
          if (result && typeof result.then === 'function') {
            result
              .then(function () { resolve({ printed: true }); })
              .catch(function (err) {
                _warn('generateBill async error:', err);
                resolve({ printed: false, error: err });
              });
            return;
          }
          // Sync result
          if (result && String(result).trim()) {
            if (typeof printBill === 'function') {
              printBill(result, btn || null, ctx.billNumber || '');
            } else if (global.electronAPI && typeof global.electronAPI.printBill === 'function') {
              global.electronAPI.printBill(result);
            }
            return resolve({ printed: true });
          }
        } else if (typeof generateThermalBill === 'function') {
          var content = generateThermalBill(orderForBill);
          if (content && typeof printBill === 'function') {
            printBill(content, btn || null, ctx.billNumber || '');
            return resolve({ printed: true });
          }
        }
        resolve({ printed: false });
      } catch (e) {
        _warn('_doPrintBill error:', e);
        resolve({ printed: false, error: e });
      }
    });
  }

  // ─── Session helpers ─────────────────────────────────────────────────────

  function _recordSessionBillPrint(ctx) {
    if (ctx.isTakeaway) return;
    if (typeof TableSessionManager === 'undefined') return;
    try {
      TableSessionManager.saveBill(ctx.table, ctx.billNumber);
      _log('Session bill recorded: table=' + ctx.table + ' bill=' + ctx.billNumber);
    } catch (e) { _warn('TableSessionManager.saveBill error:', e); }
  }

  function _setSessionStatus(tableId, status) {
    if (!tableId || tableId === 'Takeaway') return;
    if (typeof TableSessionManager === 'undefined') return;
    // 7G.SAVEFIX.4 — 'saved' is not a valid TableSessionManager status.
    // Map it to 'printed' (bill printed + order saved = same session state).
    var mappedStatus = (status === 'saved') ? 'printed' : status;
    try {
      TableSessionManager.setStatus(tableId, mappedStatus);
    } catch (e) { _warn('TableSessionManager.setStatus error:', e); }
  }

  // ─── 7G.SAVEFIX.4: Table Runtime Reflection ──────────────────────────────
  //
  // Emits the full spec event pipeline after every save/KOT action so that
  // table.js, the dashboard, and all cross-tab listeners reflect the new state
  // instantly without a backend poll or page reload.
  //
  // Spec events: table:updated, table:occupied, table:running, table:completed,
  //              seat:updated, session:updated
  //
  // Called after every _setSessionStatus() to guarantee event order:
  //   _setSessionStatus → TABLE_STATUS_CHANGED (via TableSessionManager)
  //                     → updateTableRuntime   → table:updated + state-specific event
  //
  function _updateTableRuntime(ctx, lifecycleStatus) {
    if (!ctx || !ctx.table || ctx.table === 'Takeaway' || ctx.isTakeaway) return;

    var tableId = ctx.table;
    var payload = {
      tableId:     tableId,
      orderId:     ctx.orderId  || null,
      billNumber:  ctx.billNumber || null,
      total:       ctx.total    || 0,
      status:      lifecycleStatus,
      _source:     'order-lifecycle-engine',
      _ts:         Date.now(),
    };

    
    // Always emit table:updated (catches all transition types)
    _emit('table:updated', payload);

    // Emit state-specific table event
    if (lifecycleStatus === 'running' || lifecycleStatus === 'kot_sent') {
      _emit('table:running', payload);
          } else if (lifecycleStatus === 'printed' || lifecycleStatus === 'saved') {
      _emit('table:occupied', payload);
          } else if (lifecycleStatus === 'completed' || lifecycleStatus === 'paid') {
      _emit('table:completed', payload);
          }

    // Seat runtime update — emit seat:updated with snapshot if available
    if (ctx.seatSnapshot && Array.isArray(ctx.seatSnapshot) && ctx.seatSnapshot.length) {
      _emit('seat:updated', {
        tableId:      tableId,
        seatSnapshot: ctx.seatSnapshot,
        orderId:      ctx.orderId || null,
        _source:      'order-lifecycle-engine',
      });
          }

    // Session runtime update
    _emit('session:updated', {
      tableId: tableId,
      orderId: ctx.orderId  || null,
      total:   ctx.total    || 0,
      status:  lifecycleStatus,
      _source: 'order-lifecycle-engine',
    });
      }

  // ─── Order context validator ──────────────────────────────────────────────
  //
  // 7G.SAVEFIX.3 — Validates ctx before KOT / print / save operations.
  // Returns { ok: true } on success, { ok: false, error: string } on failure.
  // Prevents partial saves from corrupt / empty order contexts.
  //
  function _validateCtx(ctx) {
    if (!ctx) {
      return { ok: false, error: 'Order context is missing' };
    }
    if (!ctx.orderId) {
      return { ok: false, error: 'Order context missing orderId' };
    }
    if (!ctx.items || !ctx.items.length) {
      return { ok: false, error: 'Cannot save/print an empty order' };
    }
    if (typeof ctx.total !== 'number' || ctx.total < 0) {
      return { ok: false, error: 'Invalid order total' };
    }
    return { ok: true };
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * createDraft()
   * Called implicitly when items are added to a fresh cart.
   * Resets internal state to 'draft'. Safe to call multiple times.
   */
  function createDraft(orderId) {
    _setState(STATES.DRAFT, orderId || null);
    _emit('order:draft', { orderId: _currentOrderId });
    _log('Draft created');
  }

  /**
   * updateState(newState)
   * Manual state override — used by counter.js session-restore paths.
   * @param {string} newState
   * @param {string} [orderId]
   */
  function updateState(newState, orderId) {
    if (!STATES[newState.toUpperCase().replace(':', '_')]) {
      // Accept raw value if it matches a STATES value
      var valid = Object.values ? Object.values(STATES) : Object.keys(STATES).map(function(k){return STATES[k];});
      if (valid.indexOf(newState) === -1) {
        _warn('updateState: unknown state "' + newState + '" — ignored');
        return false;
      }
    }
    _setState(newState, orderId || null);
    return true;
  }

  /**
   * sendKOT(ctx)
   * KOT-only: dispatches kitchen ticket, sets session status = kot_sent.
   * Does NOT save order to reports / revenue / analytics.
   *
   * @param {object} ctx   order context from counter.js _buildOrderContext()
   */
  function sendKOT(ctx) {
    _log('sendKOT() called', { orderId: ctx.orderId, table: ctx.table });

    _doPrintKOT(ctx);
    _setSessionStatus(ctx.table, 'kot_sent');

    // Mark ActiveCart if available
    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('kot_sent');
    }

    _setState(STATES.KOT_SENT, ctx.orderId);
    // 7G.SAVEFIX.4: Emit table:running so table view reflects KOT-active tables
    _updateTableRuntime(ctx, 'kot_sent');
    _emit('order:kot_sent', { orderId: ctx.orderId, table: ctx.table });

    _log('✅ sendKOT complete — state=kot_sent, NO analytics fired');
  }

  /**
   * printOnly(ctx)
   * Print bill ONLY — does NOT save, does NOT update analytics/revenue/reports.
   * Use for "print a working bill" without finalising the sale.
   *
   * ⚠ CRITICAL: This function MUST NOT call _dispatchAnalytics(). Doing so
   * would create phantom revenue entries for orders that may be voided.
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printOnly(ctx, btn) {
    _log('printOnly() called — NO analytics will fire', { orderId: ctx.orderId });

    _setState(STATES.PRINTED_ONLY, ctx.orderId);

    return _doPrintBill(ctx, btn).then(function (result) {
      // Record session status as 'printed' so table badge updates,
      // but do NOT call _dispatchAnalytics — no reports, no revenue.
      if (!ctx.isTakeaway) {
        _recordSessionBillPrint(ctx);
      }

      // Mark ActiveCart status
      if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
        ActiveCart.markStatus('printed');
      }

      _emit('order:printed_only', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber });

      _log('✅ printOnly complete — state=printed_only, analytics SKIPPED ⚠');
      return result;
    }).catch(function (err) {
      _warn('printOnly error:', err);
      throw err;
    });
  }

  /**
   * saveOrder(ctx)
   * Save order to reports / revenue / analytics WITHOUT printing.
   * Useful for billing-only shops where no physical printer is attached.
   *
   * @param {object} ctx   order context
   */
  function saveOrder(ctx) {
    _log('saveOrder() called', { orderId: ctx.orderId, table: ctx.table });

    // ── Phase 7H.5 FIX: Create invoice for save-without-print path ──────────
    if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
      try {
        var _invRec = InvoiceLifecycleManager.createInvoice({
          orderId:     ctx.orderId,
          table:       ctx.table       || '',
          total:       ctx.total       || 0,
          cashier:     ctx.cashier     || '',
          orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
          paymentMode: ctx.payment     || '',
          customerName: ctx.name       || '',
          mobileNumber: ctx.phone      || '',
        });
        if (_invRec && _invRec.invoiceNumber) {
          ctx.invoiceNumber = _invRec.invoiceNumber;
                  }
      } catch (_e) { _warn('saveOrder — createInvoice error (non-fatal):', _e); }
    }

    _setSessionStatus(ctx.table, 'saved');

    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('kot_sent'); // best approximation for saved-without-print
    }

    _setState(STATES.SAVED, ctx.orderId);
    
    // 7G.SAVEFIX.4: Emit full table runtime reflection events
    _updateTableRuntime(ctx, 'printed');

    // ✓ Analytics fires for saved state
    _dispatchAnalytics(ctx);
    _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total });
    
    _log('✅ saveOrder complete — state=saved, analytics fired');
  }

  /**
   * printAndSave(ctx, btn)
   * PRINT BILL + SAVE ORDER — the primary "finalise sale" action.
   * Prints bill AND fires full analytics pipeline.
   *
   * Flow:
   *   1. Print bill (generateBill / printBill)
   *   2. Record session bill print → status = 'printed'
   *   3. Set state = saved
   *   4. _dispatchAnalytics() → ORDER_CREATED + AnalyticsHooks + CartAnalyticsHooks
   *   5. emit order:saved
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function printAndSave(ctx, btn) {
    _log('printAndSave() called', { orderId: ctx.orderId, table: ctx.table });
    
    // ── Phase 7H.3.B: Finalization guard ─────────────────────────────────────
    // If this orderId was already finalized, block re-save completely.
    // Counter staff must use Dashboard for any reprints.
    if (_isFinalized(ctx.orderId)) {
      var _existingInvNum = _finalizedOrderIds[ctx.orderId] && _finalizedOrderIds[ctx.orderId].invoiceNumber;
                  if (btn) { btn.disabled = false; btn.innerHTML = '<span>🧾</span> Print & Save'; }
      if (typeof showToast === 'function') {
        showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
      }
      return Promise.resolve({ blocked: true, reason: 'already_finalized', orderId: ctx.orderId });
    }

    // 7G.SAVEFIX.1: Save to backend FIRST, then print, then analytics.
    // Saving first ensures the record exists even if print fails mid-way.
    return _saveOrderToBackend(ctx)
      .then(function (saveResult) {
        
        // ── Phase 7H.5 FIX: Create finalized invoice AFTER backend save ────
        // InvoiceLifecycleManager.createInvoice() assigns the permanent
        // invoice number (Layer 2) and emits invoice:created → InvoiceLedgerManager.
        // Must run BEFORE _doPrintBill() so the bill prints the correct number.
        if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
          try {
            // Check if invoice already exists for this orderId BEFORE calling createInvoice
            // createInvoice() is idempotent — returns existing record if orderId already has one.
            // We need to know if it was pre-existing so we can call recordReprint() instead
            // of treating it as PRINT #1.
            var _existingInv = InvoiceLifecycleManager.findByOrderId(ctx.orderId);
            var _invRecord = InvoiceLifecycleManager.createInvoice({
              orderId:     ctx.orderId,
              table:       ctx.table       || '',
              total:       ctx.total       || 0,
              cashier:     ctx.cashier     || '',
              orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
              paymentMode: ctx.payment     || '',
              customerName: ctx.name       || '',
              mobileNumber: ctx.phone      || '',
            });
            if (_invRecord && _invRecord.invoiceNumber) {
              ctx.invoiceNumber = _invRecord.invoiceNumber;

              if (_existingInv && _existingInv.invoiceNumber) {
                // ── 7H.3.A FIX: existing invoice — this is a REPRINT, not first print ──
                // Increment the print count and get the new label.
                var _cashierName = ctx.cashier || (typeof currentUserName !== 'undefined' ? currentUserName : '') || '';
                var _reprintedRecord = InvoiceLifecycleManager.recordReprint(_invRecord.invoiceNumber, _cashierName);
                ctx.printLabel = (_reprintedRecord && _reprintedRecord.printLabel) || ('REPRINT #' + ((_invRecord.printCount || 1) + 1));
                              } else {
                // Genuinely new invoice — PRINT #1
                ctx.printLabel = _invRecord.printLabel || 'PRINT #1';
                              }
            }
          } catch (_invErr) {
            _warn('printAndSave — InvoiceLifecycleManager.createInvoice() error (non-fatal):', _invErr);
          }
        } else {
          _warn('printAndSave — InvoiceLifecycleManager not available; invoice number not assigned.');
        }

        return _doPrintBill(ctx, btn);
      })
      .then(function (result) {
        _recordSessionBillPrint(ctx);

        if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
          ActiveCart.markStatus('printed');
        }

        _setState(STATES.SAVED, ctx.orderId);
        
        // ── Phase 7H.3.B: Mark this orderId as finalized ─────────────────────
        // From this point on, counter will be blocked from re-saving this order.
        // All future reprints must go through Dashboard/Admin panel.
        _markFinalized(ctx.orderId, ctx.invoiceNumber || '');
        
        // 7G.SAVEFIX.4: Emit full table runtime reflection events
        _updateTableRuntime(ctx, 'printed');

        // ✓ Full analytics + event pipeline fires for saved state
        // _dispatchAnalytics emits: ORDER_CREATED, PAYMENT_SUCCESS, dashboard:updated,
        //   reports:updated, customer:updated — covers all downstream consumers.
        _dispatchAnalytics(ctx);
        _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, billNumber: ctx.billNumber });
        _emit('bill:saved', { orderId: ctx.orderId, invoiceNumber: ctx.invoiceNumber || '', table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
        _emit('bill:printed', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });

        // ── FIX D (Takeaway Ledger Paid Sync) ──────────────────────────────
        // Problem: PaymentLifecycleEngine.settle() runs BEFORE printAndSave(), so
        // at settle time the invoice doesn't exist yet → ledger entry not found →
        // paymentStatus stays PENDING forever.
        // Fix: at this point invoice:created has already fired (createInvoice above)
        // and the ledger entry exists. If ctx.status is Paid (takeaway settle flow),
        // directly patch the ledger entry + re-emit payment:success with invoiceNumber.
        if ((ctx.paymentStatus === 'Paid' || ctx.status === 'Paid') && ctx.invoiceNumber) {
          try {
            if (typeof InvoiceLedgerManager !== 'undefined') {
              var _fixDentry = InvoiceLedgerManager.findByInvoiceNo(ctx.invoiceNumber);
              if (_fixDentry && _fixDentry.paymentStatus !== 'paid') {
                _fixDentry.paymentStatus  = 'paid';
                _fixDentry.invoiceStatus  = 'paid';
                _fixDentry.paidAmount     = ctx.total || _fixDentry.amount || 0;
                _fixDentry.pendingAmount  = 0;
                _fixDentry.settledAt      = Date.now();
                _fixDentry.paymentMode    = ctx.payment || _fixDentry.paymentMode || 'cash';
                _fixDentry._updatedAt     = Date.now();
                              }
            }
            if (typeof eventBus !== 'undefined') {
              eventBus.emit('payment:success', {
                invoiceNumber : ctx.invoiceNumber,
                orderId       : ctx.orderId,
                paymentStatus : 'paid',
                payments      : ctx.payments || [{ method: ctx.payment || 'cash', amount: ctx.total || 0 }],
                amount        : ctx.total || 0,
                paidAmount    : ctx.total || 0,
                pendingAmount : 0,
                totalAmount   : ctx.total || 0,
                ts            : Date.now(),
                _source       : 'ole:printAndSave:fixD',
              });
                          }
          } catch (_fixDerr) {
                      }
        }
        // ── END FIX D ──────────────────────────────────────────────────────
                
        _log('✅ printAndSave complete — state=saved, analytics fired');
        return result;
      })
      .catch(function (err) {
        _warn('printAndSave error:', err);
        throw err;
      });
  }

  /**
   * kotAndPrint(ctx, btn)
   * KOT + PRINT BILL + SAVE ORDER — full dine-in flow.
   *
   * Flow:
   *   1. Print KOT
   *   2. Set session status = kot_sent
   *   3. Print bill
   *   4. Record session bill → status = 'printed'
   *   5. Set state = saved
   *   6. _dispatchAnalytics()
   *   7. emit order:kot_sent then order:saved
   *
   * @param {object} ctx   order context
   * @param {Element} [btn]
   * @returns {Promise}
   */
  function kotAndPrint(ctx, btn) {
    _log('kotAndPrint() called', { orderId: ctx.orderId, table: ctx.table });
    
    // ── Phase 7H.3.B: Finalization guard ─────────────────────────────────────
    // If this orderId was already finalized, block re-save completely.
    if (_isFinalized(ctx.orderId)) {
      var _existingInvNum = _finalizedOrderIds[ctx.orderId] && _finalizedOrderIds[ctx.orderId].invoiceNumber;
                  if (btn) { btn.disabled = false; btn.innerHTML = '<span>🖨️</span> KOT & Print'; }
      if (typeof showToast === 'function') {
        showToast('Invoice already finalized. Please use dashboard for reprint.', 'warning');
      }
      return Promise.resolve({ blocked: true, reason: 'already_finalized', orderId: ctx.orderId });
    }

    // 7G.SAVEFIX.3 — Validate order context before doing anything.
    // Prevents partial saves or KOTs from corrupt/empty order contexts.
    var validation = _validateCtx(ctx);
    if (!validation.ok) {
      _warn('kotAndPrint() validation failed: ' + validation.error);
      return Promise.reject(new Error(validation.error));
    }

    
    // KOT print skipped — KOTRuntime (Phase 7G.3) already dispatched it before calling kotAndPrint().
    // Emit kot:created here to complete the spec event pipeline.
    _setSessionStatus(ctx.table, 'kot_sent');
    _emit('kot:created', { orderId: ctx.orderId, table: ctx.table });
    _emit('order:kot_sent', { orderId: ctx.orderId, table: ctx.table });
    
    // 7G.SAVEFIX.1: Save to backend FIRST, then print bill, then analytics.
    return _saveOrderToBackend(ctx)
      .then(function (saveResult) {
        
        // ── Phase 7H.5 FIX: Create finalized invoice AFTER backend save ────
        // Same logic as printAndSave — invoice number must exist before bill prints.
        if (typeof InvoiceLifecycleManager !== 'undefined' && typeof InvoiceLifecycleManager.createInvoice === 'function') {
          try {
            var _invRecord = InvoiceLifecycleManager.createInvoice({
              orderId:     ctx.orderId,
              table:       ctx.table       || '',
              total:       ctx.total       || 0,
              cashier:     ctx.cashier     || '',
              orderType:   ctx.isTakeaway  ? 'takeaway' : 'dine-in',
              paymentMode: ctx.payment     || '',
              customerName: ctx.name       || '',
              mobileNumber: ctx.phone      || '',
            });
            if (_invRecord && _invRecord.invoiceNumber) {
              ctx.invoiceNumber = _invRecord.invoiceNumber;
              ctx.printLabel    = _invRecord.printLabel || 'PRINT #1';
                          }
          } catch (_invErr) {
            _warn('kotAndPrint — InvoiceLifecycleManager.createInvoice() error (non-fatal):', _invErr);
          }
        } else {
          _warn('kotAndPrint — InvoiceLifecycleManager not available; invoice number not assigned.');
        }

        return _doPrintBill(ctx, btn);
      })
      .then(function (result) {
        _recordSessionBillPrint(ctx);

        if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
          ActiveCart.markStatus('printed');
        }

        _setState(STATES.SAVED, ctx.orderId);
        
        // ── Phase 7H.3.B: Mark this orderId as finalized ─────────────────────
        _markFinalized(ctx.orderId, ctx.invoiceNumber || '');
        
        // 7G.SAVEFIX.4: Emit full table runtime reflection events
        _updateTableRuntime(ctx, 'printed');

        // ✓ Full analytics fires for saved state.
        // _dispatchAnalytics emits: ORDER_CREATED, PAYMENT_SUCCESS, dashboard:updated,
        //   reports:updated, customer:updated — covers all downstream consumers.
        _dispatchAnalytics(ctx);

        _emit('order:saved', { orderId: ctx.orderId, table: ctx.table, total: ctx.total, billNumber: ctx.billNumber });
        _emit('bill:saved', { orderId: ctx.orderId, invoiceNumber: ctx.invoiceNumber || '', table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
        _emit('bill:printed', { orderId: ctx.orderId, table: ctx.table, billNumber: ctx.billNumber, _source: 'counter' });
                        
        _log('✅ kotAndPrint complete — state=saved, analytics fired');
        return result;
      })
      .catch(function (err) {
        _warn('kotAndPrint error:', err);
        throw err;
      });
  }

  /**
   * completeOrder(ctx)
   * Advance state to 'completed' after payment settlement.
   * Called from confirmSettlement() after payment is saved.
   *
   * @param {object} ctx   { orderId, table, total, payments }
   */
  function completeOrder(ctx) {
    _log('completeOrder() called', { orderId: ctx.orderId, table: ctx.table });

    _setSessionStatus(ctx.table, 'paid');

    if (typeof ActiveCart !== 'undefined' && typeof ActiveCart.markStatus === 'function') {
      ActiveCart.markStatus('settled');
    }

    _setState(STATES.COMPLETED, ctx.orderId);

    // 7G.SAVEFIX.4: Emit full table runtime reflection for completion
    _updateTableRuntime(ctx, 'completed');

    if (typeof eventBus !== 'undefined') {
      try {
        eventBus.emit('PAYMENT_SUCCESS', {
          orderId:  ctx.orderId,
          table:    ctx.table,
          total:    ctx.total,
          payments: ctx.payments || [],
          _source:  'counter',
        });
      } catch (e) { _warn('PAYMENT_SUCCESS emit error:', e); }
    }

    _emit('order:completed', { orderId: ctx.orderId, table: ctx.table, total: ctx.total });
    _log('✅ completeOrder — state=completed');
  }

  /**
   * cancelOrder(ctx)
   * Mark order as cancelled/void. Does NOT affect reports or revenue.
   * @param {object} ctx   { orderId, table, reason }
   */
  function cancelOrder(ctx) {
    _log('cancelOrder() called', { orderId: ctx.orderId, reason: ctx.reason });

    _setSessionStatus(ctx.table, 'voided');

    _setState(STATES.CANCELLED, ctx.orderId);

    if (typeof eventBus !== 'undefined') {
      try { eventBus.emit('ORDER_CANCELLED', { orderId: ctx.orderId, table: ctx.table, _source: 'counter' }); } catch (e) {}
    }

    _emit('order:cancelled', { orderId: ctx.orderId, table: ctx.table, reason: ctx.reason || '' });
    _log('✅ cancelOrder — state=cancelled');
  }

  /**
   * clearDraft()
   * Safe cart reset — removes temporary draft, emits cancellation if needed.
   * Does NOT affect analytics (no sale occurred).
   * @param {object} [ctx]   optional { orderId, table }
   */
  function clearDraft(ctx) {
    var orderId = (ctx && ctx.orderId) || _currentOrderId;
    _log('clearDraft() called' + (orderId ? ' [' + orderId + ']' : ''));

    // Only emit cancelled if an actual draft/kot_sent was in progress
    if (_currentState === STATES.DRAFT || _currentState === STATES.KOT_SENT) {
      _emit('order:cancelled', { orderId: orderId, table: (ctx && ctx.table) || null, reason: 'clear' });
    }

    // Full state reset
    _currentState   = STATES.DRAFT;
    _currentOrderId = null;
    _stateHistory   = [];

    _log('✅ clearDraft complete — envelope reset to draft');
  }

  // ─── Query helpers ────────────────────────────────────────────────────────

  /** @returns {string} current lifecycle state */
  function getState() { return _currentState; }

  /** @returns {string|null} current order ID */
  function getOrderId() { return _currentOrderId; }

  /**
   * shouldFireAnalytics()
   * Returns true if the current state warrants analytics/revenue updates.
   * Counter.js can call this as a guard before any manual analytics dispatch.
   * @returns {boolean}
   */
  function shouldFireAnalytics() {
    return ANALYTICS_STATES.indexOf(_currentState) !== -1;
  }

  // ─── Future-ready stubs ───────────────────────────────────────────────────
  // These are intentionally no-ops in Phase 7G.1.
  // Phase 7G.2 (offline/autosave/cloud) will implement them.

  /** Restore a draft from crash-recovery storage (Phase 7G.2) */
  function restoreDraft(snapshot) {
    _log('[STUB] restoreDraft — not yet implemented (Phase 7G.2)');
    return false;
  }

  /** Persist draft to offline queue (Phase 7G.2) */
  function _offlineQueue(ctx) {
    // Stub — Phase 7G.2
  }

  /** Autosave draft (Phase 7G.2) */
  function _autosaveDraft(ctx) {
    // Stub — Phase 7G.2
  }

  // ─── Diagnostics ─────────────────────────────────────────────────────────

  /**
   * status()
   * Returns current engine state for debugging.
   * @returns {{ state: string, orderId: string|null, history: Array }}
   */
  function status() {
    return {
      state:   _currentState,
      orderId: _currentOrderId,
      history: _stateHistory.slice(),
      analyticsWillFire: shouldFireAnalytics(),
    };
  }

  // ─── Expose globally ──────────────────────────────────────────────────────

  global.OrderLifecycleEngine = {
    // State constants (readonly reference)
    STATES: STATES,

    // Core lifecycle methods
    createDraft:    createDraft,
    updateState:    updateState,
    saveOrder:      saveOrder,
    printOnly:      printOnly,
    printAndSave:   printAndSave,
    sendKOT:        sendKOT,
    kotAndPrint:    kotAndPrint,
    completeOrder:  completeOrder,
    cancelOrder:    cancelOrder,
    clearDraft:     clearDraft,

    // 7G.SAVEFIX.3 — Order context validation (usable by counter.js before calling lifecycle methods)
    validateOrder:  _validateCtx,

    // Phase 7H.3.B — Finalization authority
    isFinalized:    isFinalized,

    // Queries
    getState:             getState,
    getOrderId:           getOrderId,
    shouldFireAnalytics:  shouldFireAnalytics,

    // Future stubs
    restoreDraft: restoreDraft,

    // Diagnostics
    status: status,
  };

  _log('✅ OrderLifecycleEngine loaded — Phase 7H.3.B | States: ' + Object.values
    ? Object.keys(STATES).map(function(k){return STATES[k];}).join(', ')
    : ''
  );

}(window));