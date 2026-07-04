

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
      console.log('[EventBus] ' + msg, payload);
    } else {
      console.log('[EventBus] ' + msg);
    }
  }

  function _warn(msg, err) {
    if (err !== undefined) {
      console.warn('[EventBus] ' + msg, err);
    } else {
      console.warn('[EventBus] ' + msg);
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

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content }),
    })
    .then(function(res) { return res.json(); })
    .then(function() {
      console.log('✅ [printKOT] KOT sent for order', orderId);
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

    fetch('http://localhost:5001/print/kot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: plainContent }),
    })
    .then(function(res) { return res.json(); })
    .then(function() { console.log('✅ KOT sent to printer'); })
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
    .then(function() { console.log('KOT sent to printer'); })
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
      console.log('[THERMAL PRINT] generateThermalBill() — BCM loaded, restaurantName:', _bcmPs.restaurantName);
    } else {
      console.warn('[THERMAL PRINT] generateThermalBill() — BillingConfigManager not available, using fallback values');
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
      console.log('✅ [printBill] Bill sent successfully.');
      // [PRINT ENGINE] Phase 7B.BILLING.7 — emit print:completed
      if (typeof eventBus !== 'undefined') {
        try { eventBus.emit('print:completed', { printerName: _printerName || 'default', ts: Date.now() }); } catch (_) {}
      }
      console.log('[PRINT ENGINE] print:completed emitted');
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
      console.log('[PRINT ENGINE] print:failed emitted —', err.message);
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

      // 3. Compute totals
      var subtotalRaw = parseFloat(
        orderData._precomputedTotal !== undefined ? orderData._precomputedTotal : orderData.total
      ) || 0;

      // IMPORTANT: gstRate here is a PERCENTAGE value (e.g. 2 means 2%), NOT a fraction.
      // Formula: inclusive → gstAmt = subtotal * rate / (100 + rate)
      //          exclusive → gstAmt = subtotal * rate / 100
      console.log('[GST STORAGE] generateBill() FINAL — gstRate:', gstRate, '% | taxInclusive:', taxInclusive, '| showGST:', showGST, '| subtotalRaw:', subtotalRaw);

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

      console.log('[GST STORAGE] generateBill() COMPUTED — subtotal:', subtotal, '| gstAmt:', gstAmt, '| grandTotal:', grandTotal, '| will show GST row:', (showGST && gstRate > 0 && gstAmt > 0));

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

  console.log('[print-helpers] ✅ Shared print helpers loaded (KOT + Bill). Phase 7B.BILLING.7: generateThermalBill() reads BillingConfigManager, printBill() emits print:started/completed/failed, generateBill() emits print:rendered.');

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
      console.log('[Toast] Container injected into DOM.');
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
      console.log('[Toast] ' + type.toUpperCase() + ': ' + title + (message ? ' — ' + message : ''));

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

/* ── table-session-manager.js ── */
/**
 * table-session-manager.js — Per-Table Session Storage Engine
 * NextGenAutomations POS — Phase 7E.3.2 (Merge Tables)
 *
 * SINGLE SOURCE OF TRUTH for everything happening on a table:
 *   cart items, totals, customer info, payment mode, status, timestamps.
 *
 * Session schema (one per table in localStorage):
 *   {
 *     tableId       : string   — "T1", "F2", "O4", "PH1" …
 *     sessionId     : string   — "RC<timestamp>" unique per seating
 *     status        : string   — 'available' | 'running' | 'kot_sent' | 'printed' | 'paid' | 'pending' | 'on_hold'
 *     startedAt     : number   — epoch ms when table was opened
 *     updatedAt     : number   — epoch ms of last write
 *     cart          : Array    — [{ key, name, price, qty, size?, category? }, …]
 *     meta          : Object   — { name, phone, payment, diningMode, source, covers }
 *                              covers is the SINGLE SOURCE OF TRUTH for guest count
 *     amount        : number   — cart total (auto-calculated)
 *     subtotal      : number   — pre-GST total
 *     gst           : number   — GST amount
 *     covers        : number   — guest count
 *     waiter        : string   — waiter name
 *     billNumber    : string   — e.g. "BILL-2026-1042" (set when final bill printed)
 *     billPrinted   : boolean  — true after Print Final Bill is clicked
 *     billPrintedAt : number   — epoch ms when final bill was printed
 *     paymentStatus : string   — 'unpaid' | 'paid' | 'partial'
 *     paymentMethod : string   — 'cash' | 'upi' | 'card' | 'split'
 *     paidAmount    : number   — total amount collected
 *     discount      : number   — discount applied (₹)
 *     holdAt        : number   — epoch ms when order was placed on hold
 *     holdReason    : string   — optional reason for hold
 *     resumeCount   : number   — how many times this order has been resumed
 *     settledAt     : number   — epoch ms when payment was confirmed
 *     settledBy     : string   — staff name/id who settled
 *     payments      : Array    — [{ method, amount, at }] for split-payment support
 *   }
 *
 * Storage key: "tf_table_session:T5"   (one entry per table)
 *
 * Public API (window.TableSessionManager):
 *   open(tableId, meta?)          → session   — create or resume
 *   get(tableId)                  → session|null
 *   update(tableId, patch)        → session|null
 *   saveCart(tableId, cart, meta) → session   — write cart + recalc totals
 *   setStatus(tableId, status)    → session|null
 *   saveBill(tableId, billNumber) → session|null — record final bill print; sets status='printed'
 *   savePayment(tableId, opts)   → session|null — record payment; sets status='paid'
 *   merge(primaryId, secondaryIds[], opts?) → {ok, session?, mergedIds?, error?} — combine sessions
 *   transfer(sourceId, targetId, opts?) → {ok, session?, error?} — migrate session; target must be available
 *   close(tableId)                → void      — delete session → table available
 *   hasActive(tableId)            → boolean
 *   allActive()                   → session[]
 *   pruneStale(maxAgeHours?)      → number    — removes sessions older than N hours
 *   clearAll()                    → void      — dev helper
 */

(function (global) {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────
  var PREFIX          = 'tf_table_session:';
  // ── GST_RATE: read from billing settings, fallback 0 (never hardcode 5%) ──
  // [GST RUNTIME] [BILLING CLEANUP] Phase 7B.BILLING.1:
  // GST_RATE is initialised ONCE from tf_billing_settings at module load time.
  // It is also re-synced by counter.js _getGSTRate() on each calculation.
  // This is NOT the billing runtime authority — Settings → Billing / print-helpers.js is.
  var GST_RATE = (function () {
    try {
      var raw = localStorage.getItem('tf_billing_settings');
      if (raw) {
        var cfg = JSON.parse(raw);
        if (typeof cfg.gstPercent === 'number') {
          console.log('[GST RUNTIME] TableSessionManager: GST_RATE init from tf_billing_settings:', cfg.gstPercent, '%');
          return cfg.gstPercent / 100;
        }
      }
    } catch (e) {}
    console.log('[GST RUNTIME] TableSessionManager: GST_RATE init → 0 (tf_billing_settings not found)');
    return 0; // no tax if not configured
  }());
  // ── ROUND_OFF_MODE: read from billing settings at module load ─────────────
  // Mirrors GST_RATE pattern. Values: 'none' | 'nearest_1' | 'nearest_0.5'
  // Re-read live on each calculation via _getRoundOffMode() so Settings changes
  // take effect without a page reload.
  var ROUND_OFF_MODE = (function () {
    try {
      var raw = localStorage.getItem('tf_billing_settings');
      if (raw) {
        var cfg = JSON.parse(raw);
        if (cfg.roundOffMode) {
          console.log('[ROUND-OFF RUNTIME] TableSessionManager: ROUND_OFF_MODE init:', cfg.roundOffMode);
          return cfg.roundOffMode;
        }
      }
    } catch (e) {}
    return 'none';
  }());

  function _getRoundOffMode() {
    // Always read live so a Settings change is reflected immediately
    try {
      if (typeof BillingConfigManager !== 'undefined' && BillingConfigManager.get) {
        var bcm = BillingConfigManager.get();
        if (bcm && bcm.roundOffMode) return bcm.roundOffMode;
      }
      var raw = localStorage.getItem('tf_billing_settings');
      if (raw) {
        var cfg = JSON.parse(raw);
        if (cfg.roundOffMode) return cfg.roundOffMode;
      }
    } catch (e) {}
    return ROUND_OFF_MODE || 'none';
  }

  function _applyRoundOff(amount) {
    var mode = _getRoundOffMode();
    if (mode === 'nearest_1') {
      return Math.round(amount);
    } else if (mode === 'nearest_0.5') {
      return Math.round(amount * 2) / 2;
    }
    return amount; // 'none' — no rounding
  }

  var STALE_AGE_HOURS = 18;            // auto-prune sessions older than this

  // ── Storage helpers ───────────────────────────────────────────────────────
  function _key(tableId) { return PREFIX + tableId; }

  function _read(tableId) {
    try {
      var raw = localStorage.getItem(_key(tableId));
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.warn('[TableSession] parse error for', tableId, e);
      return null;
    }
  }

  function _write(session) {
    try {
      session.updatedAt = Date.now();
      localStorage.setItem(_key(session.tableId), JSON.stringify(session));
    } catch (e) {
      console.warn('[TableSession] write error for', session.tableId, e);
    }
  }

  // ── Financial calculations ────────────────────────────────────────────────
  // Phase 7E.6.2: Use item.finalPrice when present (item-level discount applied).
  // item.basePrice is always the canonical untouched price — NEVER mutated.
  // Fallback to item.price (legacy / no discount) so all existing callers work unchanged.
  function _calcTotals(cart) {
    var subtotal = (cart || []).reduce(function (s, i) {
      // item.finalPrice = basePrice - item discount amount (set by saveItemDiscount)
      // item.price      = legacy canonical price (never mutated — Phase 7E.6.2 safety rule)
      var effectivePrice = (typeof i.finalPrice === 'number') ? i.finalPrice : (Number(i.price) || 0);
      return s + effectivePrice * (Number(i.qty) || 1);
    }, 0);
    // Also track raw item discounts total for reporting
    var itemDiscountTotal = (cart || []).reduce(function (s, i) {
      if (i.discount && typeof i.discount.amount === 'number') {
        return s + i.discount.amount * (Number(i.qty) || 1);
      }
      return s;
    }, 0);
    var gst    = Math.round(subtotal * (TableSessionManager.GST_RATE || GST_RATE) * 100) / 100;
    var rawAmount = Math.round((subtotal + gst) * 100) / 100;
    var amount = _applyRoundOff(rawAmount); // Phase 36: apply active round-off rule
    return { subtotal: subtotal, gst: gst, amount: amount, itemDiscountTotal: itemDiscountTotal };
  }

  // ─── Phase 7E.6.3: Full pricing pipeline with charges ─────────────────────
  //   subtotal → order discount → charges → tax → finalTotal
  //
  // PIPELINE:
  //   1. subtotal        — sum of (finalPrice ?? price) × qty for all cart items
  //   2. discountAmt     — order-level discount (percent or flat) on subtotal
  //   3. postDiscount    — subtotal - discountAmt  (floor 0)
  //   4. chargesTotal    — sum of all active charges; percent charges base on postDiscount
  //   5. taxBase         — postDiscount + chargesTotal
  //   6. taxAmt          — taxBase × GST_RATE
  //   7. finalTotal      — taxBase + taxAmt
  //
  // Never mutates session — returns a plain pricing envelope object.
  function _buildPricingWithCharges(session) {
    var gstRate     = TableSessionManager.GST_RATE || GST_RATE || 0.05;
    var subtotal    = session.subtotal || 0;

    // ── Order-level discount ───────────────────────────────────────────────
    var discountType  = (session.pricing && session.pricing.discountType)  || null;
    var discountValue = (session.pricing && session.pricing.discountValue != null)
                        ? Number(session.pricing.discountValue) : 0;
    var discountAmt   = 0;
    if (discountType === 'percent') {
      discountAmt = Math.round(subtotal * (discountValue / 100) * 100) / 100;
    } else if (discountType === 'flat') {
      discountAmt = Math.max(0, Math.min(discountValue, subtotal));
      discountAmt = Math.round(discountAmt * 100) / 100;
    }

    var postDiscount = Math.max(0, subtotal - discountAmt);

    // ── Charges (Phase 7E.6.3) ─────────────────────────────────────────────
    var chargesList = (session.pricing && Array.isArray(session.pricing.charges))
                      ? session.pricing.charges : [];
    var activeCharges = chargesList.filter(function (c) { return c && !c.removed; });
    var chargesTotal  = activeCharges.reduce(function (sum, c) {
      if (c.chargeType === 'percent') {
        // Percentage charge bases on post-discount subtotal
        return sum + Math.round(postDiscount * (c.value / 100) * 100) / 100;
      }
      // Flat charge
      return sum + Math.max(0, Number(c.value) || 0);
    }, 0);
    chargesTotal = Math.round(chargesTotal * 100) / 100;

    // ── Tax on (post-discount + charges) ──────────────────────────────────
    var taxBase  = Math.max(0, postDiscount + chargesTotal);
    var taxAmt   = Math.round(taxBase * gstRate * 100) / 100;
    var final    = _applyRoundOff(Math.round((taxBase + taxAmt) * 100) / 100); // Phase 36: round-off rule

    return {
      subtotal      : subtotal,
      discount      : discountAmt,
      discountType  : discountType,
      discountValue : discountValue,
      chargesTotal  : chargesTotal,
      charges       : chargesList,      // full array (includes removed ones for audit)
      tax           : taxAmt,
      finalTotal    : final,
    };
  }

  // ── ID generator ──────────────────────────────────────────────────────────
  function _newSessionId() { return 'RC' + Date.now().toString(36).toUpperCase(); }

  // ── EventBus bridge ───────────────────────────────────────────────────────
  function _emit(event, payload) {
    if (global.eventBus && typeof global.eventBus.emit === 'function') {
      global.eventBus.emit(event, payload);
    }
    // Also support uppercase EventBus (table-manager.js convention)
    if (global.EventBus && typeof global.EventBus.emit === 'function') {
      global.EventBus.emit(event, payload);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  PUBLIC API
  // ─────────────────────────────────────────────────────────────────────────
  var TableSessionManager = {

    /** Configurable GST rate (override before calling saveCart if needed) */
    GST_RATE: GST_RATE,

    // ── open ────────────────────────────────────────────────────────────────
    /**
     * Open a session for a table.
     * Returns the EXISTING session if one is already running/kot_sent/printed/pending.
     * Creates a FRESH session only if table was available (or no session exists).
     *
     * @param {string} tableId
     * @param {Object} [meta]  { name, phone, payment, diningMode, source }
     * @returns {Object} session
     */
    open: function (tableId, meta) {
      var existing = _read(tableId);
      if (existing && existing.status !== 'available') {        // Merge any new meta without overwriting cart or status
        if (meta) {
          existing.meta = Object.assign(existing.meta || {}, meta);
          _write(existing);
        }
        console.log('[TableSession] Resuming session for', tableId, '| id:', existing.sessionId,
          '| status:', existing.status, '| items:', (existing.cart || []).length);
        return existing;
      }

      // FIX: If an 'available' session already exists in localStorage (stale from a
      // previous visit where no items were added), DELETE it first so it can't be
      // misread by _enrich() as a running session with stale amount/status.
      if (existing && existing.status === 'available') {
        try { localStorage.removeItem(_key(tableId)); } catch(e) {}
        console.log('[TableSession] Removed stale available session for', tableId, 'before opening fresh.');
      }

      var session = {
        tableId:   tableId,
        sessionId: _newSessionId(),
        status:    'available',   // stays 'available' until first item is added
        startedAt: null,          // timer starts only when first item is added
        updatedAt: Date.now(),
        cart:      [],
        meta: Object.assign(
          { name: '', phone: '', payment: 'cash', diningMode: 'dine-in', source: 'counter', covers: 0 },
          meta || {}
        ),
        subtotal:  0,
        gst:       0,
        amount:    0,
        covers:    0,
        waiter:    '',
        // Phase 7E.5.1 — Kitchen lifecycle (separate from billing lifecycle)
        // Intentionally isolated from session.status so billing flow is never affected.
        kitchen: {
          status:    null,       // null | 'NEW' | 'PREPARING' | 'READY' | 'SERVED'
          updatedAt: null,       // epoch ms of last kitchen state change
          startedAt: null,       // epoch ms kitchen began preparing
          readyAt:   null,       // epoch ms marked ready/prepared
          servedAt:  null,       // epoch ms marked served (future)
        },
      };

      // FIX: Do NOT write the session to localStorage yet — only write when the
      // first item is added (inside saveCart). This prevents an empty 'available'
      // session from being misread by _enrich() on table.html after back navigation.
      // _write(session);  <-- intentionally deferred to saveCart()
      console.log('[TableSession] Prepared new session for', tableId, '| id:', session.sessionId, '(not yet persisted)');
      // Note: TABLE_SESSION_OPENED event is also deferred until saveCart() first write.
      return session;
    },

    // ── get ─────────────────────────────────────────────────────────────────
    /** Read a session. Returns null if none exists. */
    get: function (tableId) {
      return _read(tableId);
    },

    // ── update ──────────────────────────────────────────────────────────────
    /** Merge a partial patch into an existing session. */
    update: function (tableId, patch) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] update() — no session found for', tableId);
        return null;
      }
      Object.assign(session, patch);
      _write(session);
      return session;
    },

    // ── saveCart ────────────────────────────────────────────────────────────
    /**
     * Persist the cart (and optional meta) into the table session.
     * Automatically recalculates subtotal / GST / total.
     * Auto-creates a session if none exists.
     *
     * @param {string}  tableId
     * @param {Array}   cart    — array of cart item objects
     * @param {Object}  [meta]  — partial meta fields to merge
     * @returns {Object} session
     */
    saveCart: function (tableId, cart, meta) {
      console.log(
        '[SAVECART INPUT]',
        'table=', tableId,
        'cart=', JSON.stringify(cart),
        'count=', cart.length
      );
      var session = _read(tableId);
      var isNewSession = !session;
      if (!session) {
        session = this.open(tableId, meta);
      }

      // ── SAFETY WALL (Phase 7C.3) ─────────────────────────────────────────
      // Block any caller that passes an empty cart from destroying an active
      // session that already holds items. Covers every possible call site —
      // _navBackToTables(), beforeunload races, or any future caller.
      // Only 'printed', 'kot_sent', 'paid', and 'running' are protected; 'available' is not (an
      // empty cart on an available table is correct state after clearOrder).
      if ((!cart || !cart.length) &&
          session &&
          session.cart &&
          session.cart.length &&
          (session.status === 'printed' || session.status === 'paid' || session.status === 'kot_sent' || session.status === 'running' || session.status === 'on_hold')) {
        console.warn(
          '[saveCart BLOCKED EMPTY OVERWRITE]',
          {
            tableId:            tableId,
            existingCartLength: session.cart.length,
            status:             session.status,
            blockedCart:        JSON.stringify(cart)
          }
        );
        return session;
      }
      // ── END SAFETY WALL ──────────────────────────────────────────────────

      session.cart = cart || [];
      var totals   = _calcTotals(session.cart);
      session.subtotal = totals.subtotal;
      session.gst      = totals.gst;
      session.amount   = totals.amount;

      if (meta) {
        session.meta = Object.assign(session.meta || {}, meta);
      }

      // Promote status to 'running' when the FIRST item is added.
      // Also start the timer now (startedAt stays null until this moment).
      if (session.cart.length > 0 && session.status === 'available') {
        session.status    = 'running';
        session.startedAt = session.startedAt || Date.now(); // set once, never overwritten
      }

      // ── FIX: If cart is empty and this is a brand-new session (never
      // persisted to localStorage yet), do NOT write anything. This is the
      // "user opened counter and came back without adding items" case.
      // The table stays available — no ghost session in localStorage.
      if ((!cart || !cart.length) && isNewSession) {
        console.log('[saveCart] Empty cart on new session — skipping write for', tableId, '(table stays available)');
        return session;
      }

      _write(session);

      // Emit TABLE_SESSION_OPENED now (deferred from open()) on the very first write
      if (isNewSession) {
        _emit('TABLE_SESSION_OPENED', { tableId: tableId, sessionId: session.sessionId });
      }

      _emit('TABLE_CART_UPDATED', {
        tableId: tableId,
        amount:  session.amount,
        items:   session.cart.length,
      });
      return session;
    },

    // ── setStatus ───────────────────────────────────────────────────────────
    /**
     * Update status field only.
     * Valid transitions: running → kot_sent → printed → paid → (close)
     *
     * @param {string} tableId
     * @param {string} status   'running' | 'kot_sent' | 'printed' | 'paid' | 'pending'
     * @returns {Object|null} session
     */
    setStatus: function (tableId, status) {
      var session = _read(tableId);
      if (!session) return null;
      session.status = status;
      _write(session);
      _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: status });
      return session;
    },

    // ── setKitchenStatus (Phase 7E.5.1) ─────────────────────────────────────
    /**
     * Update the kitchen sub-object ONLY. Does NOT touch session.status.
     * Billing lifecycle is fully isolated from kitchen lifecycle.
     *
     * Valid kitchenStatus: 'NEW' | 'PREPARING' | 'READY' | 'SERVED'
     * Emits KITCHEN_STATUS_UPDATED → table.js + counter.js react instantly.
     *
     * @param {string} tableId
     * @param {string} kitchenStatus
     * @param {string} [orderId]
     * @returns {Object|null} session
     */
    setKitchenStatus: function (tableId, kitchenStatus, orderId) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] setKitchenStatus() — no session for', tableId);
        return null;
      }
      var now = Date.now();
      if (!session.kitchen || typeof session.kitchen !== 'object') {
        session.kitchen = { status: null, updatedAt: null, startedAt: null, readyAt: null, servedAt: null };
      }
      session.kitchen.status    = kitchenStatus;
      session.kitchen.updatedAt = now;
      if (kitchenStatus === 'PREPARING' && !session.kitchen.startedAt) session.kitchen.startedAt = now;
      if (kitchenStatus === 'READY')   session.kitchen.readyAt  = now;
      if (kitchenStatus === 'SERVED')  session.kitchen.servedAt = now;
      _write(session);
      _emit('KITCHEN_STATUS_UPDATED', {
        tableId:       tableId,
        orderId:       orderId || null,
        kitchenStatus: kitchenStatus,
        kitchen:       session.kitchen,
      });
      console.log('[TableSession] setKitchenStatus ✅', tableId, '→', kitchenStatus);
      return session;
    },

    // ── saveBill ─────────────────────────────────────────────────────────────
    /**
     * Record that the final customer bill has been printed.
     * Sets status → 'printed', stores billNumber + billPrintedAt.
     * Does NOT clear the cart — session remains fully active for payment.
     *
     * Safe to call multiple times (idempotent on billNumber if unchanged).
     *
     * @param {string} tableId
     * @param {string} billNumber  — e.g. "BILL-2026-1042"
     * @returns {Object|null} updated session
     */
    saveBill: function (tableId, billNumber) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] saveBill() — no session found for', tableId);
        return null;
      }
      session.status       = 'printed';
      session.billPrinted  = true;
      session.billNumber   = billNumber || session.billNumber || '';
      session.billPrintedAt = Date.now();
      session.updatedAt    = Date.now();
      _write(session);
      _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'printed', billNumber: billNumber });
      console.log('[TableSession] saveBill ✅', tableId, '→ printed | bill:', billNumber);
      return session;
    },

    // ── savePayment ───────────────────────────────────────────────────────────
    /**
     * Phase 7E.7.1 — Multi-Payment Split Settlement
     *
     * Record a FULL or PARTIAL payment leg. Appends to session.payments[].
     * When the accumulated paidAmount covers the grand total (remaining ≤ 0),
     * the session is automatically marked PAID and settledAt is stamped.
     *
     * This replaces the single-method approach.  Callers must pass the full
     * payments[] array (from the UI) or individual legs one at a time.
     *
     * TWO calling modes
     * ─────────────────
     * A) FULL SETTLEMENT (single or multi-leg at once):
     *      savePayment(tableId, {
     *        payments  : [{ method, amount }, { method, amount }, …],
     *        discount  : 0,
     *        settledBy : 'Ravi',
     *      })
     *
     * B) LEGACY / SINGLE LEG (backward-compatible):
     *      savePayment(tableId, {
     *        method    : 'cash',
     *        amount    : 2400,
     *        discount  : 0,
     *        settledBy : 'Ravi',
     *      })
     *
     * Validation rules (Phase 7E.7.1):
     *   • Every leg must have amount > 0
     *   • No single leg may exceed the grand total
     *   • Total across all legs must NOT exceed grand total (no over-payment)
     *   • At least one leg required
     *
     * Session fields written:
     *   payments[]     — full ledger of all payment legs
     *   paidAmount     — sum of all leg amounts
     *   paymentStatus  — 'paid' | 'partial'
     *   paymentMethod  — primary method (first leg) | 'split' when >1 leg
     *   status         — 'paid' only when remaining ≤ 0
     *   settledAt/By   — stamped only on full settlement
     *
     * Timeline events appended to session.history[]:
     *   { type: 'payment_partial', … }  — for each intermediate leg
     *   { type: 'settlement_complete', … } — when remaining reaches 0
     *
     * @param {string} tableId
     * @param {Object} opts
     *   @param {Array}  [opts.payments]  — array of { method, amount, note?, payerName? }
     *   @param {string} [opts.method]    — legacy single-leg shorthand
     *   @param {number} [opts.amount]    — legacy single-leg shorthand
     *   @param {number} [opts.discount]  — order-level discount (₹), default 0
     *   @param {string} [opts.settledBy] — staff name/id
     *   @param {string} [opts.note]      — free-text note on settlement
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    savePayment: function (tableId, opts) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] savePayment() — no session found for', tableId);
        return { ok: false, error: 'No session found for ' + tableId };
      }
      opts = opts || {};
      var now = Date.now();

      // ── Normalise input into a legs array ─────────────────────────────────
      var legs;
      if (Array.isArray(opts.payments) && opts.payments.length > 0) {
        legs = opts.payments;
      } else if (opts.method || opts.amount) {
        // Legacy single-leg mode — wrap in array for unified processing
        legs = [{ method: opts.method || 'cash', amount: opts.amount || 0, note: opts.note || '' }];
      } else {
        return { ok: false, error: 'savePayment: no payments or method/amount provided.' };
      }

      // ── Derive grand total for validation ─────────────────────────────────
      // Use pricing pipeline if available, else fall back to session.amount.
      // Discount is deducted at the top level (not per-leg).
      var discount   = Number(opts.discount) || session.discount || 0;
      var grandTotal = Math.max(0, Math.round(((session.amount || 0) - discount) * 100) / 100);

      // ── Validation ────────────────────────────────────────────────────────
      // R1: Each leg must have amount > 0
      for (var vi = 0; vi < legs.length; vi++) {
        var leg = legs[vi];
        if (!leg || !(Number(leg.amount) > 0)) {
          return { ok: false, error: 'Each payment leg must have a positive amount. Leg ' + vi + ' is invalid.' };
        }
      }

      // R2: Total across legs must not exceed grand total
      var legsTotal = legs.reduce(function (s, l) { return s + (Number(l.amount) || 0); }, 0);
      legsTotal = Math.round(legsTotal * 100) / 100;
      if (legsTotal > grandTotal + 0.01) {   // 0.01 tolerance for float rounding
        return {
          ok: false,
          error: 'Payment total ₹' + legsTotal + ' exceeds grand total ₹' + grandTotal + '. Reduce payment amounts.',
        };
      }

      // ── Build existing payments ledger ────────────────────────────────────
      // Always start from existing ledger so partial payments accumulate.
      if (!Array.isArray(session.payments)) session.payments = [];

      // Append each new leg
      legs.forEach(function (leg) {
        session.payments.push({
          method    : leg.method    || 'cash',
          amount    : Math.round((Number(leg.amount) || 0) * 100) / 100,
          note      : leg.note      || opts.note || '',
          payerName : leg.payerName || '',   // future: per-payer tracking
          settledBy : opts.settledBy || '',
          at        : now,
        });
      });

      // ── Recalculate totals ─────────────────────────────────────────────────
      session.paidAmount = Math.round(
        session.payments.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0) * 100
      ) / 100;

      var remaining = Math.max(0, Math.round((grandTotal - session.paidAmount) * 100) / 100);

      session.discount = discount;

      // ── Derive paymentMethod label ────────────────────────────────────────
      var uniqueMethods = {};
      session.payments.forEach(function (p) { uniqueMethods[p.method] = true; });
      var methodKeys = Object.keys(uniqueMethods);
      session.paymentMethod = (methodKeys.length > 1) ? 'split' : (methodKeys[0] || 'cash');

      // ── Timeline events ───────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];

      if (remaining > 0.01) {
        // Partial payment — session stays 'printed', paymentStatus = 'partial'
        session.paymentStatus = 'partial';
        // DO NOT change session.status yet — billing flow untouched
        session.history.push({
          type      : 'payment_partial',
          legs      : legs.map(function (l) { return { method: l.method, amount: Number(l.amount) }; }),
          paidSoFar : session.paidAmount,
          remaining : remaining,
          grandTotal: grandTotal,
          at        : now,
          by        : opts.settledBy || '',
          note      : 'Partial payment: ₹' + session.paidAmount + ' of ₹' + grandTotal + ' (₹' + remaining + ' remaining)',
        });
        _write(session);
        console.log('[TableSession] savePayment PARTIAL', tableId,
          '| paid=₹' + session.paidAmount, '| remaining=₹' + remaining,
          '| method=' + session.paymentMethod);
        _emit('PAYMENT_PARTIAL', { tableId: tableId, paidAmount: session.paidAmount, remaining: remaining });
        return { ok: true, session: session, remaining: remaining };
      }

      // ── Full settlement (remaining ≤ 0.01) ────────────────────────────────
      session.status        = 'paid';
      session.paymentStatus = 'paid';
      session.settledAt     = now;
      session.settledBy     = opts.settledBy || '';
      session.updatedAt     = now;

      session.history.push({
        type        : 'settlement_complete',
        payments    : session.payments.slice(),   // snapshot of full ledger
        paidAmount  : session.paidAmount,
        grandTotal  : grandTotal,
        discount    : discount,
        paymentMethod: session.paymentMethod,
        at          : now,
        by          : opts.settledBy || '',
        note        : 'Settlement complete: ₹' + session.paidAmount + ' via ' + session.paymentMethod,
      });

      _write(session);

      _emit('TABLE_STATUS_CHANGED', {
        tableId      : tableId,
        status       : 'paid',
        paymentMethod: session.paymentMethod,
        payments     : session.payments.slice(),
        paidAmount   : session.paidAmount,
        grandTotal   : grandTotal,
      });
      _emit('PAYMENT_SUCCESS', {
        tableId      : tableId,
        paymentMethod: session.paymentMethod,
        payments     : session.payments.slice(),
        amount       : session.paidAmount,
      });

      console.log('[TableSession] savePayment ✅ SETTLED', tableId,
        '→ paid | method=' + session.paymentMethod,
        '| ₹' + session.paidAmount,
        '| legs=' + session.payments.length);

      return { ok: true, session: session, remaining: 0 };
    },

    // ── addPaymentLeg ─────────────────────────────────────────────────────────
    /**
     * Phase 7E.7.1 — Add a single partial payment leg to an open session.
     * Convenience wrapper around savePayment for incremental leg-by-leg flow.
     *
     * @param {string} tableId
     * @param {string} method   — 'cash' | 'upi' | 'card' | 'wallet' | 'loyalty'
     * @param {number} amount   — amount for THIS leg
     * @param {Object} [opts]   — { discount, settledBy, note, payerName }
     * @returns {{ ok, session?, remaining?, error? }}
     */
    addPaymentLeg: function (tableId, method, amount, opts) {
      return this.savePayment(tableId, Object.assign({}, opts || {}, {
        payments: [{ method: method, amount: amount, note: (opts && opts.note) || '' }],
      }));
    },

    // ── getPaymentSummary ─────────────────────────────────────────────────────
    /**
     * Phase 7E.7.1 — Return a live payment summary for the UI.
     * Does NOT modify the session.
     *
     * @param {string} tableId
     * @param {number} [discountOverride] — pass current UI discount value
     * @returns {{ grandTotal, paidAmount, remaining, paymentStatus, payments[], methods[] }}
     */
    getPaymentSummary: function (tableId, discountOverride) {
      var session = _read(tableId);
      if (!session) return null;
      var discount   = (discountOverride != null) ? Number(discountOverride) : (session.discount || 0);
      var grandTotal = Math.max(0, Math.round(((session.amount || 0) - discount) * 100) / 100);
      var paidAmount = Array.isArray(session.payments)
        ? Math.round(session.payments.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0) * 100) / 100
        : 0;
      var remaining  = Math.max(0, Math.round((grandTotal - paidAmount) * 100) / 100);
      var methods    = [];
      (session.payments || []).forEach(function (p) {
        if (methods.indexOf(p.method) === -1) methods.push(p.method);
      });
      return {
        grandTotal   : grandTotal,
        paidAmount   : paidAmount,
        remaining    : remaining,
        paymentStatus: remaining <= 0.01 ? 'paid' : (paidAmount > 0 ? 'partial' : 'unpaid'),
        payments     : (session.payments || []).slice(),
        methods      : methods,
      };
    },

    // ── close ───────────────────────────────────────────────────────────────
    /**
     * Close (delete) a table session — table returns to 'available'.
     * Call this AFTER payment is confirmed and the table is physically cleared.
     *
     * Emits BOTH TABLE_SESSION_CLOSED and TABLE_STATUS_CHANGED('available') so
     * every device (table.js, counter.js, table-draft-sync.js) updates instantly.
     * TABLE_STATUS_CHANGED triggers TableDraftSync to DELETE the MongoDB draft,
     * which is the cross-device clear signal.
     *
     * @param {string} tableId
     */
    close: function (tableId) {
      try {
        localStorage.removeItem(_key(tableId));
        console.log('[TableSession] Session closed for', tableId);
        _emit('TABLE_SESSION_CLOSED', { tableId: tableId });
        _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'available' });
      } catch (e) {
        console.warn('[TableSession] close error for', tableId, e);
      }
    },

    // ── hasActive ────────────────────────────────────────────────────────────
    /** Returns true if a non-available session exists for this table. */
    hasActive: function (tableId) {
      var s = _read(tableId);
      return !!(s && s.status !== 'available' && s.status !== null);
    },

    // ── allActive ────────────────────────────────────────────────────────────
    /**
     * Returns every active session across all tables.
     * Used by TableManager._enrich() to overlay live data onto table cards.
     */
    allActive: function () {
      var results = [];
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k || k.indexOf(PREFIX) !== 0) continue;
          try {
            var s = JSON.parse(localStorage.getItem(k));
            if (s && s.status !== 'available') results.push(s);
          } catch (_) {}
        }
      } catch (e) {}
      return results;
    },

    // ── pruneStale ───────────────────────────────────────────────────────────
    /**
     * Remove sessions older than maxAgeHours (default: STALE_AGE_HOURS = 18).
     * Call once on app startup (table.js or counter.js init).
     *
     * @param {number} [maxAgeHours]
     * @returns {number} count of sessions pruned
     */
    pruneStale: function (maxAgeHours) {
      var cutoff = Date.now() - ((maxAgeHours || STALE_AGE_HOURS) * 60 * 60 * 1000);
      var pruned = 0;
      var keys   = [];
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf(PREFIX) === 0) keys.push(k);
        }
        keys.forEach(function (k) {
          try {
            var s = JSON.parse(localStorage.getItem(k));
            if (s && s.startedAt && s.startedAt < cutoff) {
              localStorage.removeItem(k);
              pruned++;
              console.info('[TableSession] Pruned stale session:', s.tableId,
                '(started', new Date(s.startedAt).toLocaleTimeString(), ')');
              _emit('TABLE_SESSION_CLOSED', { tableId: s.tableId, reason: 'stale' });
            }
          } catch (_) {}
        });
      } catch (e) {}
      if (pruned > 0) console.log('[TableSession] Pruned', pruned, 'stale session(s).');
      return pruned;
    },

    // ── getCovers ─────────────────────────────────────────────────────────────
    /**
     * Phase 7E.2: Single-source covers read.
     * Always reads from session.meta.covers — never from legacy session.covers.
     * Returns 0 if no session or covers not set.
     *
     * @param {string} tableId
     * @returns {number} guest count
     */
    getCovers: function (tableId) {
      var session = _read(tableId);
      if (!session) return 0;
      return parseInt((session.meta && session.meta.covers) || 0, 10) || 0;
    },

    // ── setCovers ─────────────────────────────────────────────────────────────
    /**
     * Phase 7E.2: Update covers without touching anything else in the session.
     * Safe to call from table view, counter, or any future analytics module.
     * Writes to session.meta.covers ONLY — single source of truth.
     *
     * @param {string} tableId
     * @param {number} count
     * @returns {Object|null} updated session
     */
    setCovers: function (tableId, count) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] setCovers() — no session found for', tableId);
        return null;
      }
      session.meta = session.meta || {};
      session.meta.covers = parseInt(count, 10) || 0;
      _write(session);
      _emit('TABLE_COVERS_UPDATED', { tableId: tableId, covers: session.meta.covers });
      return session;
    },

    // ── Analytics foundation (Phase 7E.2) ────────────────────────────────────
    /**
     * Returns an analytics snapshot for every active session.
     * Architecture prepared for:
     *   - occupancy analytics (covers per table, per floor)
     *   - avg spend per guest (session.amount / meta.covers)
     *   - peak crowd reports (group by startedAt hour)
     *
     * @returns {Array<Object>} analytics records
     */
    analyticsSnapshot: function () {
      return this.allActive().map(function (s) {
        var covers = parseInt((s.meta && s.meta.covers) || 0, 10) || 0;
        var amount = s.amount || 0;
        return {
          tableId       : s.tableId,
          sessionId     : s.sessionId,
          status        : s.status,
          covers        : covers,
          amount        : amount,
          spendPerGuest : covers > 0 ? Math.round(amount / covers) : null,
          startedAt     : s.startedAt,
          startHour     : s.startedAt ? new Date(s.startedAt).getHours() : null,
          waiter        : (s.meta && s.meta.waiter && s.meta.waiter.name) || s.waiter || '',
          diningMode    : (s.meta && s.meta.diningMode) || 'dine-in',
        };
      });
    },

    // ── clearAll ─────────────────────────────────────────────────────────────

    /** Dev helper: wipe ALL table sessions. */
    clearAll: function () {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
      keys.forEach(function (k) { localStorage.removeItem(k); });
      console.log('[TableSession] All sessions cleared (' + keys.length + ')');
    },

    // ── transfer ─────────────────────────────────────────────────────────────
    /**
     * Phase 7E.3.1 — Table Transfer
     *
     * Migrates a full session from sourceTableId → targetTableId
     * without creating a new session. Session continuity is preserved:
     * cart, totals, waiter, covers, KOT state, bill state, timestamps,
     * payment state, meta, and history timeline.
     *
     * SAFETY RULES:
     *   - Source must have an active (non-available) session.
     *   - Target must be AVAILABLE (no active session).
     *   - Blocked statuses on target: running, kot_sent, printed, paid, pending.
     *
     * STORAGE:
     *   Writes  tf_table_session:<targetId>   (migrated session)
     *   Removes tf_table_session:<sourceId>   (source freed)
     *
     * TIMELINE:
     *   Appends a transfer event to session.history[]:
     *     { type:'transfer', from, to, at, by? }
     *
     * EVENTS emitted:
     *   TABLE_TRANSFERRED   { fromTableId, toTableId, sessionId }
     *   TABLE_SESSION_CLOSED { tableId: sourceId, reason:'transferred' }
     *   TABLE_SESSION_OPENED { tableId: targetId, sessionId }
     *   TABLE_STATUS_CHANGED { tableId: targetId, status: session.status }
     *   TABLE_STATUS_CHANGED { tableId: sourceId, status: 'available' }
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Object} [opts]         { by: staffName }
     * @returns {{ ok:boolean, session?:Object, error?:string }}
     */
    transfer: function (sourceTableId, targetTableId, opts) {
      opts = opts || {};

      // ── 1. Read source session ─────────────────────────────────────────────
      var sourceSession = _read(sourceTableId);
      if (!sourceSession) {
        return { ok: false, error: 'No active session on source table ' + sourceTableId };
      }
      if (sourceSession.status === 'available') {
        return { ok: false, error: 'Source table ' + sourceTableId + ' has no active session to transfer.' };
      }

      // ── 2. Validate target is AVAILABLE ───────────────────────────────────
      var targetSession = _read(targetTableId);
      var BLOCKED_STATUSES = ['running', 'kot_sent', 'printed', 'paid', 'pending'];
      if (targetSession && BLOCKED_STATUSES.indexOf(targetSession.status) !== -1) {
        return {
          ok: false,
          error: 'Target table ' + targetTableId + ' is not available (status: ' + targetSession.status + ').',
        };
      }

      // ── 3. Clone the source session into target ────────────────────────────
      // Deep clone so we never accidentally mutate the source object before removal
      var migratedSession;
      try {
        migratedSession = JSON.parse(JSON.stringify(sourceSession));
      } catch (e) {
        return { ok: false, error: 'Session clone failed: ' + e.message };
      }

      // Repoint tableId — everything else stays intact
      migratedSession.tableId = targetTableId;

      // ── 4. Append transfer event to history timeline ───────────────────────
      if (!Array.isArray(migratedSession.history)) migratedSession.history = [];
      migratedSession.history.push({
        type : 'transfer',
        from : sourceTableId,
        to   : targetTableId,
        at   : Date.now(),
        by   : opts.by || '',
        note : 'Transferred ' + sourceTableId + ' \u2192 ' + targetTableId,
      });

      // ── 5. Atomic write: target first, then remove source ─────────────────
      try {
        migratedSession.updatedAt = Date.now();
        localStorage.setItem(_key(targetTableId), JSON.stringify(migratedSession));
      } catch (e) {
        return { ok: false, error: 'Failed to write target session: ' + e.message };
      }

      try {
        localStorage.removeItem(_key(sourceTableId));
      } catch (e) {
        // Non-fatal: target already written; log and continue
        console.warn('[TableSession] transfer() — failed to remove source key for', sourceTableId, e);
      }

      // ── 6. Emit events ────────────────────────────────────────────────────
      _emit('TABLE_TRANSFERRED', {
        fromTableId : sourceTableId,
        toTableId   : targetTableId,
        sessionId   : migratedSession.sessionId,
      });
      _emit('TABLE_SESSION_CLOSED', { tableId: sourceTableId, reason: 'transferred' });
      _emit('TABLE_SESSION_OPENED', { tableId: targetTableId, sessionId: migratedSession.sessionId });
      _emit('TABLE_STATUS_CHANGED', { tableId: targetTableId, status: migratedSession.status });
      _emit('TABLE_STATUS_CHANGED', { tableId: sourceTableId, status: 'available' });

      console.log(
        '[TableSession][7E.3.1] ✅ Transfer complete:',
        sourceTableId, '→', targetTableId,
        '| status:', migratedSession.status,
        '| ₹' + (migratedSession.amount || 0),
        '| items:', (migratedSession.cart || []).length
      );

      return { ok: true, session: migratedSession };
    },

    // ── merge ─────────────────────────────────────────────────────────────────
    /**
     * Phase 7E.3.2 — Merge Tables
     *
     * Merges one or more secondary ("guest") table sessions into a primary
     * ("master") table session. The primary table becomes the single billing
     * point; each secondary table is freed to 'available'.
     *
     * MERGE STRATEGY:
     *   Carts are concatenated. If the same item key exists in both carts,
     *   quantities are summed (e.g. two tables both ordered Butter Chicken).
     *   Covers are summed. Totals are recalculated from the merged cart.
     *   Primary waiter is preserved. Secondary waiters are noted in meta.
     *   Status follows the most advanced state across all sessions
     *   (kot_sent > running; printed > kot_sent; etc.)
     *   Original startedAt is kept (earliest across all merged sessions).
     *
     * SAFETY RULES:
     *   1. Primary must have an active session (not 'available').
     *   2. Each secondary must have an active session (not 'available').
     *   3. Neither primary nor any secondary may be 'paid'.
     *   4. Prevent self-merge (secondary === primary).
     *   5. Prevent duplicate secondaries in the same call.
     *   6. Prevent merging a table that is already listed in
     *      primary session.meta.mergedTables (circular / double-merge guard).
     *
     * SESSION MODEL additions:
     *   session.meta.mergedTables = [
     *     { tableId, sessionId, waiter, covers, amount, mergedAt }
     *   ]
     *
     * TIMELINE:
     *   Appends a merge event to session.history[]:
     *     { type:'merge', primary, secondaries:[], at, by? }
     *
     * STORAGE:
     *   Writes  tf_table_session:<primaryId>    (enriched master session)
     *   Removes tf_table_session:<secondaryId>  (for each secondary)
     *
     * EVENTS emitted:
     *   TABLE_MERGED         { primaryTableId, mergedTableIds[], sessionId }
     *   TABLE_SESSION_CLOSED { tableId: secondaryId, reason:'merged' }  × N
     *   TABLE_STATUS_CHANGED { tableId: secondaryId, status:'available' } × N
     *   TABLE_STATUS_CHANGED { tableId: primaryId,  status: mergedStatus }
     *   TABLE_CART_UPDATED   { tableId: primaryId,  amount, items }
     *
     * @param {string}   primaryTableId
     * @param {string[]} secondaryTableIds   — one or more tables to merge in
     * @param {Object}   [opts]              { by: staffName }
     * @returns {{ ok:boolean, session?:Object, error?:string }}
     */
    merge: function (primaryTableId, secondaryTableIds, opts) {
      opts = opts || {};

      // ── 0. Normalise & deduplicate secondaries ─────────────────────────────
      if (!Array.isArray(secondaryTableIds) || secondaryTableIds.length === 0) {
        return { ok: false, error: 'No secondary tables provided.' };
      }
      var seen = {};
      var deduped = [];
      for (var di = 0; di < secondaryTableIds.length; di++) {
        var sid = secondaryTableIds[di];
        if (sid === primaryTableId) {
          return { ok: false, error: 'Cannot merge a table into itself (' + sid + ').' };
        }
        if (seen[sid]) {
          return { ok: false, error: 'Duplicate secondary table: ' + sid + '.' };
        }
        seen[sid] = true;
        deduped.push(sid);
      }

      // ── 1. Read & validate primary ─────────────────────────────────────────
      var primary = _read(primaryTableId);
      if (!primary) {
        return { ok: false, error: 'No active session on primary table ' + primaryTableId + '.' };
      }
      if (primary.status === 'available') {
        return { ok: false, error: 'Primary table ' + primaryTableId + ' has no active session.' };
      }
      if (primary.status === 'paid') {
        return { ok: false, error: 'Cannot merge into a paid table (' + primaryTableId + ').' };
      }

      // ── 2. Read & validate all secondaries ─────────────────────────────────
      var secondarySessions = [];
      var alreadyMerged = (primary.meta && Array.isArray(primary.meta.mergedTables))
        ? primary.meta.mergedTables.map(function (m) { return m.tableId; })
        : [];

      for (var si = 0; si < deduped.length; si++) {
        var secId = deduped[si];

        // Circular merge guard
        if (alreadyMerged.indexOf(secId) !== -1) {
          return { ok: false, error: 'Table ' + secId + ' has already been merged into ' + primaryTableId + '.' };
        }

        var sec = _read(secId);
        if (!sec) {
          return { ok: false, error: 'No active session on secondary table ' + secId + '.' };
        }
        if (sec.status === 'available') {
          return { ok: false, error: 'Secondary table ' + secId + ' has no active session to merge.' };
        }
        if (sec.status === 'paid') {
          return { ok: false, error: 'Cannot merge a paid table (' + secId + ').' };
        }
        secondarySessions.push(sec);
      }

      // ── 3. Deep-clone primary to avoid mutation before write ───────────────
      var merged;
      try {
        merged = JSON.parse(JSON.stringify(primary));
      } catch (e) {
        return { ok: false, error: 'Session clone failed: ' + e.message };
      }

      // ── 4. Merge carts (combine by item key, sum qty) ─────────────────────
      var cartMap = {};
      // Seed with primary cart
      (merged.cart || []).forEach(function (item) {
        var k = item.key || (item.name + ':' + (item.size || ''));
        cartMap[k] = JSON.parse(JSON.stringify(item));
      });
      // Layer in each secondary cart
      secondarySessions.forEach(function (sec) {
        (sec.cart || []).forEach(function (item) {
          var k = item.key || (item.name + ':' + (item.size || ''));
          if (cartMap[k]) {
            cartMap[k].qty = (cartMap[k].qty || 1) + (item.qty || 1);
          } else {
            cartMap[k] = JSON.parse(JSON.stringify(item));
          }
        });
      });
      merged.cart = Object.values(cartMap);

      // ── 5. Recalculate totals ──────────────────────────────────────────────
      var subtotal = merged.cart.reduce(function (s, i) {
        return s + (Number(i.price) || 0) * (Number(i.qty) || 1);
      }, 0);
      var gstRate  = TableSessionManager.GST_RATE || 0.05;
      var gst      = Math.round(subtotal * gstRate * 100) / 100;
      merged.subtotal = subtotal;
      merged.gst      = gst;
      merged.amount   = Math.round((subtotal + gst) * 100) / 100;

      // ── 6. Sum covers ──────────────────────────────────────────────────────
      var primaryCovers = parseInt((primary.meta && primary.meta.covers) || primary.covers || 0, 10);
      var addedCovers   = secondarySessions.reduce(function (sum, sec) {
        return sum + parseInt((sec.meta && sec.meta.covers) || sec.covers || 0, 10);
      }, 0);
      var totalCovers = primaryCovers + addedCovers;
      merged.covers           = totalCovers;
      merged.meta             = merged.meta || {};
      merged.meta.covers      = totalCovers;

      // ── 7. Determine merged status (most advanced wins) ───────────────────
      var STATUS_RANK = { running: 1, kot_sent: 2, printed: 3, pending: 4 };
      var highestRank = STATUS_RANK[primary.status] || 1;
      secondarySessions.forEach(function (sec) {
        var rank = STATUS_RANK[sec.status] || 1;
        if (rank > highestRank) highestRank = rank;
      });
      var rankToStatus = { 1: 'running', 2: 'kot_sent', 3: 'printed', 4: 'pending' };
      merged.status = rankToStatus[highestRank] || 'running';

      // ── 8. Earliest startedAt wins ────────────────────────────────────────
      var earliestStart = primary.startedAt || Date.now();
      secondarySessions.forEach(function (sec) {
        if (sec.startedAt && sec.startedAt < earliestStart) {
          earliestStart = sec.startedAt;
        }
      });
      merged.startedAt = earliestStart;

      // ── 9. Track merged tables in meta ────────────────────────────────────
      if (!Array.isArray(merged.meta.mergedTables)) merged.meta.mergedTables = [];
      var now = Date.now();
      secondarySessions.forEach(function (sec) {
        var secWaiter = (sec.meta && sec.meta.waiter && sec.meta.waiter.name)
          || sec.waiter || '';
        merged.meta.mergedTables.push({
          tableId   : sec.tableId,
          sessionId : sec.sessionId,
          waiter    : secWaiter,
          covers    : parseInt((sec.meta && sec.meta.covers) || sec.covers || 0, 10),
          amount    : sec.amount || 0,
          mergedAt  : now,
        });
      });

      // ── 10. Append to timeline history ────────────────────────────────────
      if (!Array.isArray(merged.history)) merged.history = [];
      merged.history.push({
        type        : 'merge',
        primary     : primaryTableId,
        secondaries : deduped.slice(),
        at          : now,
        by          : opts.by || '',
        note        : 'Merged ' + deduped.join(', ') + ' \u2192 ' + primaryTableId,
      });

      // ── 11. Atomic writes: primary first, then remove secondaries ─────────
      try {
        merged.updatedAt = now;
        localStorage.setItem(_key(primaryTableId), JSON.stringify(merged));
      } catch (e) {
        return { ok: false, error: 'Failed to write merged session: ' + e.message };
      }

      var removedIds = [];
      deduped.forEach(function (secId) {
        try {
          localStorage.removeItem(_key(secId));
          removedIds.push(secId);
        } catch (e) {
          console.warn('[TableSession] merge() — failed to remove secondary key for', secId, e);
        }
      });

      // ── 12. Emit events ───────────────────────────────────────────────────
      _emit('TABLE_MERGED', {
        primaryTableId  : primaryTableId,
        mergedTableIds  : deduped.slice(),
        sessionId       : merged.sessionId,
        amount          : merged.amount,
      });
      deduped.forEach(function (secId) {
        _emit('TABLE_SESSION_CLOSED', { tableId: secId, reason: 'merged' });
        _emit('TABLE_STATUS_CHANGED', { tableId: secId, status: 'available' });
      });
      _emit('TABLE_STATUS_CHANGED', { tableId: primaryTableId, status: merged.status });
      _emit('TABLE_CART_UPDATED', {
        tableId : primaryTableId,
        amount  : merged.amount,
        items   : merged.cart.length,
      });

      console.log(
        '[TableSession][7E.3.2] ✅ Merge complete: [' + deduped.join(', ') + '] → ' + primaryTableId,
        '| status:', merged.status,
        '| ₹' + merged.amount,
        '| items:', merged.cart.length,
        '| covers:', merged.covers
      );

      return { ok: true, session: merged, mergedIds: removedIds };
    },

    // ── split ─────────────────────────────────────────────────────────────────
    /**
     * Phase 7E.3.3.3 — Split To Table
     *
     * Moves a subset of items (with specific quantities) from a source table
     * session into a brand-new live session on an available target table.
     * Both tables become fully independent billing sessions after the split.
     *
     * SPLIT STRATEGY:
     *   For each item in splitItems[], the source cart quantity is reduced by
     *   the requested split quantity. Items that reach qty=0 are removed from
     *   the source cart. The target gets a brand-new session seeded with the
     *   split items. Totals are recalculated independently for both sessions.
     *   Source waiter, covers, and meta are preserved. Target receives its own
     *   sessionId with a fresh startedAt timestamp.
     *
     * SAFETY RULES:
     *   1. Source must have an active session (not 'available').
     *   2. Source must NOT be 'paid'.
     *   3. Target must be AVAILABLE — no active session allowed.
     *   4. splitItems must be a non-empty array: [{ key, qty }]
     *   5. Each splitQty must be ≥ 1 and ≤ sourceItem.qty.
     *   6. After the split, source must have ≥ 1 item remaining.
     *   7. The same item key cannot appear twice in splitItems[].
     *
     * SESSION MODEL additions (both sessions):
     *   session.splitOrigin    = sourceTableId   (set on target only)
     *   session.splitChildren  = [targetTableId] (appended on source)
     *   session.parentTable    = sourceTableId   (set on target)
     *
     * TIMELINE:
     *   Source: { type:'split_out', to, items:[{name,qty}], at, by? }
     *   Target: { type:'split_in',  from, items:[{name,qty}], at, by? }
     *
     * STORAGE:
     *   Writes  tf_table_session:<sourceId>  (reduced cart)
     *   Writes  tf_table_session:<targetId>  (new session with split items)
     *
     * EVENTS emitted:
     *   TABLE_SPLIT             { sourceTableId, targetTableId, sessionId, splitItems }
     *   TABLE_SESSION_OPENED    { tableId: targetId, sessionId }
     *   TABLE_STATUS_CHANGED    { tableId: sourceId, status: sourceStatus }
     *   TABLE_STATUS_CHANGED    { tableId: targetId, status: 'running' }
     *   TABLE_CART_UPDATED      { tableId: sourceId, amount, items }
     *   TABLE_CART_UPDATED      { tableId: targetId, amount, items }
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Array}  splitItems      — [{ key: string, qty: number }, …]
     * @param {Object} [opts]          — { by: staffName }
     * @returns {{ ok:boolean, sourceSession?:Object, targetSession?:Object, error?:string }}
     */
    split: function (sourceTableId, targetTableId, splitItems, opts) {
      opts = opts || {};

      // ── 1. Validate splitItems input ───────────────────────────────────────
      if (!Array.isArray(splitItems) || splitItems.length === 0) {
        return { ok: false, error: 'No items selected for split.' };
      }

      // Deduplicate keys in splitItems — same key twice is a caller error
      var seenKeys = {};
      for (var ki = 0; ki < splitItems.length; ki++) {
        var si = splitItems[ki];
        if (!si || !si.key) return { ok: false, error: 'Each splitItem must have a key.' };
        if (seenKeys[si.key]) return { ok: false, error: 'Duplicate item key in split: ' + si.key };
        seenKeys[si.key] = true;
        if (!si.qty || si.qty < 1) return { ok: false, error: 'Split quantity must be ≥ 1 for: ' + si.key };
      }

      // ── 2. Read & validate source session ─────────────────────────────────
      var sourceSession = _read(sourceTableId);
      if (!sourceSession) {
        return { ok: false, error: 'No active session on source table ' + sourceTableId + '.' };
      }
      if (sourceSession.status === 'available') {
        return { ok: false, error: 'Source table ' + sourceTableId + ' has no active session to split.' };
      }
      if (sourceSession.status === 'paid') {
        return { ok: false, error: 'Cannot split a paid session (' + sourceTableId + ').' };
      }

      // ── 3. Validate target is AVAILABLE ───────────────────────────────────
      var targetSession = _read(targetTableId);
      var BLOCKED = ['running', 'kot_sent', 'printed', 'paid', 'pending'];
      if (targetSession && BLOCKED.indexOf(targetSession.status) !== -1) {
        return {
          ok: false,
          error: 'Target table ' + targetTableId + ' is not available (status: ' + targetSession.status + ').',
        };
      }

      // ── 4. Validate each splitItem against source cart ────────────────────
      var sourceCart = (sourceSession.cart || []).map(function (item) {
        return JSON.parse(JSON.stringify(item)); // deep clone
      });

      var splitValidated = []; // { sourceItem (clone), splitQty }
      for (var vi = 0; vi < splitItems.length; vi++) {
        var req    = splitItems[vi];
        var srcItem = null;
        for (var ci = 0; ci < sourceCart.length; ci++) {
          if (sourceCart[ci].key === req.key) { srcItem = sourceCart[ci]; break; }
        }
        if (!srcItem) {
          return { ok: false, error: 'Item not found in source cart: ' + req.key };
        }
        if (req.qty > (srcItem.qty || 1)) {
          return {
            ok: false,
            error: 'Cannot split ' + req.qty + ' of "' + srcItem.name +
              '" — only ' + (srcItem.qty || 1) + ' on ' + sourceTableId + '.',
          };
        }
        splitValidated.push({ srcItem: srcItem, splitQty: req.qty });
      }

      // ── 5. Ensure source retains ≥ 1 item after split ─────────────────────
      // Build the resulting source cart in memory to check
      var resultSourceCart = sourceCart.map(function (item) { return JSON.parse(JSON.stringify(item)); });
      for (var ri = 0; ri < splitValidated.length; ri++) {
        var sv = splitValidated[ri];
        for (var rci = 0; rci < resultSourceCart.length; rci++) {
          if (resultSourceCart[rci].key === sv.srcItem.key) {
            resultSourceCart[rci].qty = (resultSourceCart[rci].qty || 1) - sv.splitQty;
            break;
          }
        }
      }
      var remainingItems = resultSourceCart.filter(function (i) { return (i.qty || 0) > 0; });
      if (remainingItems.length === 0) {
        return {
          ok: false,
          error: 'Cannot split all items — source table ' + sourceTableId +
            ' must retain at least 1 item. Use Transfer instead.',
        };
      }

      // ── 6. Build target cart (split items) ────────────────────────────────
      var targetCart = splitValidated.map(function (sv) {
        var item = JSON.parse(JSON.stringify(sv.srcItem));
        item.qty = sv.splitQty;
        return item;
      });

      // ── 7. Build human-readable split item summary for timeline ───────────
      var splitSummary = splitValidated.map(function (sv) {
        return { name: sv.srcItem.name, qty: sv.splitQty, key: sv.srcItem.key };
      });

      var now = Date.now();

      // ── 8. Mutate source session: reduce/remove split items ───────────────
      var updatedSourceSession = JSON.parse(JSON.stringify(sourceSession));
      updatedSourceSession.cart = remainingItems;

      var srcTotals = _calcTotals(updatedSourceSession.cart);
      updatedSourceSession.subtotal = srcTotals.subtotal;
      updatedSourceSession.gst      = srcTotals.gst;
      updatedSourceSession.amount   = srcTotals.amount;

      // Linkage: track which tables were split from this session
      if (!Array.isArray(updatedSourceSession.splitChildren)) updatedSourceSession.splitChildren = [];
      updatedSourceSession.splitChildren.push(targetTableId);

      // Timeline event on source
      if (!Array.isArray(updatedSourceSession.history)) updatedSourceSession.history = [];
      updatedSourceSession.history.push({
        type  : 'split_out',
        to    : targetTableId,
        items : splitSummary,
        at    : now,
        by    : opts.by || '',
        note  : 'Split ' + splitSummary.length + ' item(s) from ' + sourceTableId + ' \u2192 ' + targetTableId,
      });

      // ── 9. Build target session (fresh, independent) ──────────────────────
      var targetNewSession = {
        tableId       : targetTableId,
        sessionId     : _newSessionId(),
        status        : 'running',
        startedAt     : now,
        updatedAt     : now,
        cart          : targetCart,
        meta: Object.assign(
          { name: '', phone: '', payment: 'cash', diningMode: 'dine-in', source: 'split', covers: 0 },
          {}
        ),
        subtotal      : 0,
        gst           : 0,
        amount        : 0,
        covers        : 0,
        waiter        : updatedSourceSession.waiter || '',
        billNumber    : '',
        billPrinted   : false,
        paymentStatus : 'unpaid',
        paidAmount    : 0,
        discount      : 0,
        payments      : [],
        // Split linkage metadata
        splitOrigin   : sourceTableId,
        parentTable   : sourceTableId,
        splitChildren : [],
        history       : [],
      };

      var tgtTotals = _calcTotals(targetNewSession.cart);
      targetNewSession.subtotal = tgtTotals.subtotal;
      targetNewSession.gst      = tgtTotals.gst;
      targetNewSession.amount   = tgtTotals.amount;

      // Timeline event on target
      targetNewSession.history.push({
        type  : 'split_in',
        from  : sourceTableId,
        items : splitSummary,
        at    : now,
        by    : opts.by || '',
        note  : 'Received split from ' + sourceTableId + ' \u2192 ' + targetTableId,
      });

      // ── 10. Atomic writes: source update first, then target ───────────────
      try {
        updatedSourceSession.updatedAt = now;
        localStorage.setItem(_key(sourceTableId), JSON.stringify(updatedSourceSession));
      } catch (e) {
        return { ok: false, error: 'Failed to update source session: ' + e.message };
      }

      try {
        localStorage.setItem(_key(targetTableId), JSON.stringify(targetNewSession));
      } catch (e) {
        // Rollback: restore the original source session
        try { localStorage.setItem(_key(sourceTableId), JSON.stringify(sourceSession)); } catch (_) {}
        return { ok: false, error: 'Failed to write target session: ' + e.message };
      }

      // ── 11. Emit events ───────────────────────────────────────────────────
      _emit('TABLE_SPLIT', {
        sourceTableId : sourceTableId,
        targetTableId : targetTableId,
        sessionId     : targetNewSession.sessionId,
        splitItems    : splitSummary,
        sourceAmount  : updatedSourceSession.amount,
        targetAmount  : targetNewSession.amount,
      });
      _emit('TABLE_SESSION_OPENED', { tableId: targetTableId, sessionId: targetNewSession.sessionId });
      _emit('TABLE_STATUS_CHANGED', { tableId: sourceTableId, status: updatedSourceSession.status });
      _emit('TABLE_STATUS_CHANGED', { tableId: targetTableId, status: 'running' });
      _emit('TABLE_CART_UPDATED', {
        tableId : sourceTableId,
        amount  : updatedSourceSession.amount,
        items   : updatedSourceSession.cart.length,
      });
      _emit('TABLE_CART_UPDATED', {
        tableId : targetTableId,
        amount  : targetNewSession.amount,
        items   : targetNewSession.cart.length,
      });

      console.log(
        '[TableSession][7E.3.3.3] \u2705 Split complete:', sourceTableId, '\u2192', targetTableId,
        '| split items:', splitSummary.length,
        '| source \u20b9' + updatedSourceSession.amount + ' (' + updatedSourceSession.cart.length + ' items)',
        '| target \u20b9' + targetNewSession.amount + ' (' + targetNewSession.cart.length + ' items)'
      );

      return {
        ok            : true,
        sourceSession : updatedSourceSession,
        targetSession : targetNewSession,
      };
    },

    // ── holdOrder ────────────────────────────────────────────────────────────
    /**
     * Phase 7E.4 — Place an active order on hold.
     *
     * WHAT IT DOES:
     *   - Sets status → 'on_hold'
     *   - Records holdAt + holdReason in the session
     *   - Appends a 'order_held' timeline event to session.history
     *   - Preserves ALL cart data, meta, waiter, covers, notes, modifiers
     *
     * WHAT IT DOES NOT:
     *   - Does NOT print KOT
     *   - Does NOT settle payment
     *   - Does NOT clear or corrupt the session
     *
     * SAFETY GATES:
     *   - Blocks hold on 'paid', 'available', 'on_hold' (already held) statuses
     *
     * @param {string} tableId
     * @param {Object} [opts]
     *   @param {string} [opts.reason]  — optional hold reason (e.g. "Guest stepped out")
     *   @param {string} [opts.by]      — staff name/id who placed the hold
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    holdOrder: function (tableId, opts) {
      var session = _read(tableId);
      opts = opts || {};

      if (!session) {
        return { ok: false, error: 'No active session found for ' + tableId };
      }

      // ── Safety gates ──────────────────────────────────────────────────────
      if (session.status === 'paid') {
        return { ok: false, error: 'Cannot hold a PAID table (' + tableId + ').' };
      }
      if (session.status === 'available') {
        return { ok: false, error: 'Cannot hold an AVAILABLE table (' + tableId + ').' };
      }
      if (session.status === 'on_hold') {
        return { ok: false, error: 'Table ' + tableId + ' is already on hold.' };
      }

      var now = Date.now();

      // Preserve the pre-hold status so resume can restore it correctly
      session.preHoldStatus = session.status;
      session.status        = 'on_hold';
      session.holdAt        = now;
      session.holdReason    = opts.reason || '';

      // ── Timeline event ────────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type   : 'order_held',
        at     : now,
        by     : opts.by || '',
        reason : opts.reason || '',
        note   : 'Order placed on hold' + (opts.reason ? ' — ' + opts.reason : ''),
      });

      _write(session);

      _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'on_hold' });
      _emit('TABLE_ORDER_HELD', {
        tableId   : tableId,
        sessionId : session.sessionId,
        heldAt    : now,
        reason    : opts.reason || '',
      });

      console.log('[TableSession][7E.4] ✅ Order held for', tableId,
        '| preHoldStatus:', session.preHoldStatus,
        '| reason:', opts.reason || '(none)');

      return { ok: true, session: session };
    },

    // ── resumeOrder ──────────────────────────────────────────────────────────
    /**
     * Phase 7E.4 — Resume a held order.
     *
     * WHAT IT DOES:
     *   - Restores status to the pre-hold status (running / kot_sent / printed / pending)
     *   - Clears holdAt + holdReason
     *   - Increments resumeCount
     *   - Appends an 'order_resumed' timeline event to session.history
     *   - All cart, waiter, covers, notes, customer info is untouched
     *
     * SAFETY GATES:
     *   - Only works on sessions with status === 'on_hold'
     *
     * @param {string} tableId
     * @param {Object} [opts]
     *   @param {string} [opts.by]  — staff name/id who resumed the order
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    resumeOrder: function (tableId, opts) {
      var session = _read(tableId);
      opts = opts || {};

      if (!session) {
        return { ok: false, error: 'No session found for ' + tableId };
      }
      if (session.status !== 'on_hold') {
        return { ok: false, error: 'Table ' + tableId + ' is not on hold (status: ' + session.status + ').' };
      }

      var now = Date.now();

      // Restore the pre-hold status (defaults to 'running' if missing for safety)
      var restoredStatus = session.preHoldStatus || 'running';
      session.status = restoredStatus;

      // Increment resume counter
      session.resumeCount = (session.resumeCount || 0) + 1;

      // Clear hold fields
      var wasHeldAt      = session.holdAt;
      var wasHeldReason  = session.holdReason;
      delete session.preHoldStatus;
      session.holdAt     = null;
      session.holdReason = '';

      // ── Timeline event ────────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type         : 'order_resumed',
        at           : now,
        by           : opts.by || '',
        heldAt       : wasHeldAt,
        heldReason   : wasHeldReason || '',
        resumeCount  : session.resumeCount,
        restoredTo   : restoredStatus,
        note         : 'Order resumed (×' + session.resumeCount + ') → ' + restoredStatus,
      });

      _write(session);

      _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: restoredStatus });
      _emit('TABLE_ORDER_RESUMED', {
        tableId      : tableId,
        sessionId    : session.sessionId,
        resumedAt    : now,
        restoredTo   : restoredStatus,
        resumeCount  : session.resumeCount,
      });

      console.log('[TableSession][7E.4] ✅ Order resumed for', tableId,
        '| status restored to:', restoredStatus,
        '| resumeCount:', session.resumeCount);

      return { ok: true, session: session };
    },

    // ── closeAndClear ────────────────────────────────────────────────────────
    /**
     * Close session AND clear the table immediately to 'available'.
     * Call this after payment is confirmed and the table should be freed.
     *
     * @param {string} tableId
     */
    closeAndClear: function (tableId) {
      this.close(tableId);
      // Emit a specific event so dashboard/table-manager can react
      _emit('TABLE_PAYMENT_COMPLETE', { tableId: tableId });
      console.log('[TableSession] Payment complete — table', tableId, 'freed.');
    },

    // ── clearTable (O4) ──────────────────────────────────────────────────────
    /**
     * O4: Clear Table flow — destroys the active session for a PAID table
     * and emits TABLE_CLEARED so all views can update.
     *
     * SAFETY:  Only proceeds if session.status === 'paid'.
     *          Silently returns false for running/unpaid/unknown sessions.
     *
     * @param  {string} tableId
     * @returns {boolean} true if cleared, false if blocked
     */
    clearTable: function (tableId) {
      var session = _read(tableId);

      // Safety gate: only allow clearing PAID sessions
      if (!session) {
        console.warn('[TableSession][O4] clearTable() — no session found for', tableId);
        return false;
      }
      if (session.status !== 'paid') {
        console.warn('[TableSession][O4] clearTable() BLOCKED — session status is "' + session.status +
          '" for table ' + tableId + '. Must be "paid" to clear.');
        return false;
      }

      // Destroy the session
      try {
        localStorage.removeItem(_key(tableId));
        console.log('[TableSession][O4] ✅ Table', tableId, 'cleared. Session destroyed.');
      } catch (e) {
        console.warn('[TableSession][O4] clearTable() — remove error for', tableId, e);
        return false;
      }

      // Emit both the generic close event and the O4-specific cleared event
      _emit('TABLE_SESSION_CLOSED', { tableId: tableId, reason: 'cleared' });
      _emit('TABLE_CLEARED',        { tableId: tableId });
      _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'available' });

      return true;
    },

    // ── saveItemDiscount (Phase 7E.6.2) ──────────────────────────────────────
    saveItemDiscount: function (tableId, itemKey, discountObj) {
      var session = _read(tableId);
      if (!session) return { ok: false, error: 'No session found for ' + tableId };
      if (!Array.isArray(session.cart) || !session.cart.length) return { ok: false, error: 'Cart is empty for ' + tableId };

      var item = null;
      for (var i = 0; i < session.cart.length; i++) {
        if (session.cart[i].key === itemKey) { item = session.cart[i]; break; }
      }
      if (!item) return { ok: false, error: 'Item not found in cart: ' + itemKey };

      discountObj = discountObj || {};
      var type  = discountObj.type  || 'percent';
      var value = Number(discountObj.value) || 0;
      var note  = discountObj.note  || '';

      // Phase 7E.6.2 Safety Rule 1: NEVER mutate item.price (canonical base price)
      if (typeof item.basePrice !== 'number') {
        item.basePrice = Number(item.price) || 0;  // snapshot once
      }
      var basePrice = item.basePrice;

      // Validate + clamp
      if (type === 'percent') {
        if (value < 0 || value > 100) return { ok: false, error: 'Percentage must be 0–100.' };
      } else {
        if (value < 0)         return { ok: false, error: 'Flat discount cannot be negative.' };
        if (value > basePrice) return { ok: false, error: 'Flat discount (₹' + value + ') exceeds item price (₹' + basePrice + ').' };
      }

      // Calculate per-unit discount amount
      var discountAmount = 0;
      if (type === 'percent') {
        discountAmount = Math.round(basePrice * (value / 100) * 100) / 100;
      } else {
        discountAmount = Math.round(Math.min(value, basePrice) * 100) / 100;
      }

      // Apply layered pricing — item.price untouched
      item.discount   = { type: type, value: value, amount: discountAmount, note: note, appliedAt: new Date().toISOString() };
      item.finalPrice = Math.max(0, Math.round((basePrice - discountAmount) * 100) / 100);

      // Recalculate session totals (Phase 7E.6.2: _calcTotals now reads finalPrice)
      var totals       = _calcTotals(session.cart);
      session.subtotal = totals.subtotal;
      session.gst      = totals.gst;
      session.amount   = totals.amount;

      // Re-apply full pricing pipeline (discount + charges) on updated subtotal
      if (session.pricing) {
        var updatedEnv = _buildPricingWithCharges(session);
        session.pricing = updatedEnv;
        session.finalTotal = updatedEnv.finalTotal;
      }

      // Timeline
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type: 'item_discount_applied', at: new Date().toISOString(),
        itemKey: itemKey, itemName: item.name,
        note: note || ('Item discount: ' + (type === 'percent' ? value + '%' : '₹' + value) + ' on ' + item.name),
        discount: { type: type, value: value, amount: discountAmount }, finalPrice: item.finalPrice,
      });

      session.updatedAt = new Date().toISOString();
      _write(session);
      _emit('ITEM_DISCOUNT_APPLIED', { tableId: tableId, itemKey: itemKey, itemName: item.name,
        discountType: type, discountValue: value, discountAmt: discountAmount, finalPrice: item.finalPrice, newSubtotal: session.subtotal });
      console.log('[TableSession][7E.6.2] saveItemDiscount \u2705', tableId, '| item:', item.name, '| finalPrice: ₹' + item.finalPrice);
      return { ok: true, session: session, item: item };
    },

    // ── removeItemDiscount (Phase 7E.6.2) ────────────────────────────────────
    removeItemDiscount: function (tableId, itemKey) {
      var session = _read(tableId);
      if (!session) return { ok: false, error: 'No session found for ' + tableId };

      var item = null;
      for (var i = 0; i < session.cart.length; i++) {
        if (session.cart[i].key === itemKey) { item = session.cart[i]; break; }
      }
      if (!item) return { ok: false, error: 'Item not found: ' + itemKey };
      if (!item.discount) return { ok: true, session: session, item: item }; // no-op

      var removedDiscount = item.discount;
      item.finalPrice = item.basePrice || Number(item.price) || 0; // restore to base
      item.discount   = null;

      var totals       = _calcTotals(session.cart);
      session.subtotal = totals.subtotal;
      session.gst      = totals.gst;
      session.amount   = totals.amount;

      if (session.pricing && session.pricing.discountType) {
        var gstRate2 = TableSessionManager.GST_RATE || GST_RATE || 0.05;
        var pDiscAmt2 = 0;
        if (session.pricing.discountType === 'percent') {
          pDiscAmt2 = Math.round(session.subtotal * (session.pricing.discountValue / 100) * 100) / 100;
        } else {
          pDiscAmt2 = Math.max(0, Math.min(session.pricing.discountValue, session.subtotal));
        }
        // Phase 7E.6.3: use full pipeline to preserve charges
        var updatedEnv2 = _buildPricingWithCharges(session);
        session.pricing = updatedEnv2;
        session.finalTotal = updatedEnv2.finalTotal;
      } else if (session.pricing && Array.isArray(session.pricing.charges) && session.pricing.charges.length) {
        // No discount but charges present — still recompute
        var updatedEnv2b = _buildPricingWithCharges(session);
        session.pricing  = updatedEnv2b;
        session.finalTotal = updatedEnv2b.finalTotal;
      }

      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({ type: 'item_discount_removed', at: new Date().toISOString(),
        itemKey: itemKey, itemName: item.name, note: 'Item discount removed from ' + item.name, removedDiscount: removedDiscount });

      session.updatedAt = new Date().toISOString();
      _write(session);
      _emit('ITEM_DISCOUNT_REMOVED', { tableId: tableId, itemKey: itemKey, itemName: item.name, newSubtotal: session.subtotal });
      console.log('[TableSession][7E.6.2] removeItemDiscount \u2705', tableId, '| item:', item.name);
      return { ok: true, session: session, item: item };
    },

        // ── saveDiscount (Phase 7E.6.1) ──────────────────────────────────────────
    /**
     * Persist a discount to the session WITHOUT mutating item prices.
     * Builds a future-ready pricing envelope:
     *   session.pricing = { subtotal, discount, tax, charges, finalTotal }
     * Also writes convenience fields (session.discount, session.finalTotal)
     * so legacy readers (confirmSettlement, openSettlementPopup) still work.
     *
     * @param {string} tableId
     * @param {Object} discountObj
     *   @param {string} discountObj.type   'percent' | 'flat'
     *   @param {number} discountObj.value  percentage (0-100) or flat ₹ amount
     *   @param {string} [discountObj.note] optional reason / label
     * @returns {Object|null} updated session, or null if not found / invalid
     */
    saveDiscount: function (tableId, discountObj) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] saveDiscount() — no session for', tableId);
        return null;
      }

      discountObj = discountObj || {};
      var type  = discountObj.type  || 'flat';
      var value = Number(discountObj.value) || 0;
      var note  = discountObj.note  || '';

      // ── Safety rules ────────────────────────────────────────────────────
      if (type === 'percent') {
        value = Math.min(100, Math.max(0, value));          // clamp 0–100
      }

      var subtotal = session.subtotal || 0;
      var gstRate  = TableSessionManager.GST_RATE || GST_RATE || 0.05;

      // Calculate flat discount amount
      var discountAmt = 0;
      if (type === 'percent') {
        discountAmt = Math.round(subtotal * (value / 100) * 100) / 100;
      } else {
        discountAmt = Math.min(value, subtotal);            // prevent negative
        discountAmt = Math.max(0, Math.round(discountAmt * 100) / 100);
      }

      // ── Build pricing envelope via pipeline (Phase 7E.6.3) ────────────────
      // Temporarily write discount type/value so _buildPricingWithCharges reads them
      if (!session.pricing) session.pricing = {};
      session.pricing.discountType  = type;
      session.pricing.discountValue = value;
      // Preserve existing charges array across discount changes
      // (session.pricing.charges already set if charges were added earlier)

      var envelope   = _buildPricingWithCharges(session);
      discountAmt    = envelope.discount;
      var finalTotal = envelope.finalTotal;

      session.pricing = envelope;

      // ── Convenience fields (legacy compatibility) ────────────────────────
      session.discount   = discountAmt;
      session.finalTotal = finalTotal;
      // NOTE: session.amount (pre-discount grand total) is intentionally
      // NOT overwritten — it remains the canonical pre-discount total.

      // ── Timeline event ────────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type   : 'discount_applied',
        at     : new Date().toISOString(),
        note   : note || ('Discount applied: ' + (type === 'percent' ? value + '%' : '₹' + value)),
        pricing: {
          discountType : type,
          discountValue: value,
          discountAmt  : discountAmt,
          finalTotal   : finalTotal,
        },
      });

      session.updatedAt = new Date().toISOString();
      _write(session);

      _emit('DISCOUNT_APPLIED', {
        tableId      : tableId,
        discountType : type,
        discountValue: value,
        discountAmt  : discountAmt,
        finalTotal   : finalTotal,
        pricing      : session.pricing,
      });

      console.log('[TableSession] saveDiscount ✅', tableId,
        '→', type === 'percent' ? value + '%' : '₹' + value,
        '| discountAmt ₹' + discountAmt, '| finalTotal ₹' + finalTotal);
      return session;
    },

    // ── removeDiscount (Phase 7E.6.1) ────────────────────────────────────────
    /**
     * Clear any active discount from the session.
     * Resets session.pricing to the canonical pre-discount totals.
     *
     * @param {string} tableId
     * @returns {Object|null} updated session
     */
    removeDiscount: function (tableId) {
      var session = _read(tableId);
      if (!session) {
        console.warn('[TableSession] removeDiscount() — no session for', tableId);
        return null;
      }

      var gstRate = TableSessionManager.GST_RATE || GST_RATE || 0.05;

      // Clear discount type/value but preserve charges
      if (!session.pricing) session.pricing = {};
      session.pricing.discountType  = null;
      session.pricing.discountValue = 0;

      var envelope = _buildPricingWithCharges(session);
      var amount   = envelope.finalTotal;

      session.pricing = envelope;
      session.discount   = 0;
      session.finalTotal = amount;

      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type : 'discount_removed',
        at   : new Date().toISOString(),
        note : 'Discount removed',
      });

      session.updatedAt = new Date().toISOString();
      _write(session);

      _emit('DISCOUNT_REMOVED', { tableId: tableId, finalTotal: amount });
      console.log('[TableSession] removeDiscount ✅', tableId, '→ finalTotal ₹' + amount);
      return session;
    },

    // ── getPricing (Phase 7E.6.1) ─────────────────────────────────────────────
    /**
     * Return the active pricing envelope for a table.
     * Falls back gracefully to a computed envelope when no discount has been set.
     *
     * @param {string} tableId
     * @returns {Object} pricing  { subtotal, discount, tax, charges, finalTotal }
     */
    getPricing: function (tableId) {
      var session = _read(tableId);
      if (!session) {
        return { subtotal: 0, discount: 0, tax: 0, charges: [], chargesTotal: 0, finalTotal: 0 };
      }
      if (session.pricing) return session.pricing;

      // Fallback: rebuild from session totals (no charges/discount stored yet)
      var subtotal = session.subtotal || 0;
      var tax      = session.gst      || 0;
      var discount = session.discount || 0;
      return {
        subtotal      : subtotal,
        discount      : discount,
        discountType  : null,
        discountValue : 0,
        chargesTotal  : 0,
        charges       : [],
        tax           : tax,
        finalTotal    : session.finalTotal || session.amount || 0,
      };
    },

    // ════════════════════════════════════════════════════════════════════════
    //  Phase 7E.6.3 — CHARGES ENGINE
    //  saveCharge / removeCharge / getCharges
    //
    //  Charges pipeline (separate from discounts):
    //    subtotal → order discount → charges → tax → finalTotal
    //
    //  Charge object shape:
    //    {
    //      id         : string    — unique charge ID (tf_chg_<timestamp>_<rand>)
    //      label      : string    — e.g. "Service Charge", "Packaging"
    //      chargeType : 'flat' | 'percent'
    //      value      : number    — flat ₹ amount OR percentage 0-100
    //      amount     : number    — computed flat equivalent at time of save
    //      note       : string    — optional reason / note
    //      appliedAt  : ISO string
    //      removed    : boolean   — soft-deleted (preserved for audit trail)
    //      removedAt  : ISO string | undefined
    //    }
    //
    //  Stored at: session.pricing.charges  (array)
    // ════════════════════════════════════════════════════════════════════════

    /**
     * Add a charge to the session.
     * The charge is appended to session.pricing.charges[] and the pricing
     * pipeline is recomputed deterministically.
     *
     * @param {string} tableId
     * @param {Object} chargeObj
     *   @param {string} chargeObj.label      — display name (required)
     *   @param {string} chargeObj.chargeType — 'flat' | 'percent'
     *   @param {number} chargeObj.value      — flat ₹ OR percentage 0-100
     *   @param {string} [chargeObj.note]     — optional note
     * @returns {{ ok: boolean, session?: Object, charge?: Object, error?: string }}
     */
    saveCharge: function (tableId, chargeObj) {
      var session = _read(tableId);
      if (!session) {
        return { ok: false, error: 'No session found for ' + tableId };
      }

      chargeObj = chargeObj || {};
      var label      = (chargeObj.label || '').trim();
      var chargeType = chargeObj.chargeType || 'flat';
      var value      = Number(chargeObj.value);
      var note       = chargeObj.note || '';

      // ── Validation ─────────────────────────────────────────────────────
      if (!label) {
        return { ok: false, error: 'Charge label is required.' };
      }
      if (chargeType !== 'flat' && chargeType !== 'percent') {
        return { ok: false, error: 'chargeType must be "flat" or "percent".' };
      }
      if (isNaN(value) || value < 0) {
        return { ok: false, error: 'Charge value must be a non-negative number.' };
      }
      if (chargeType === 'percent') {
        if (value > 100) return { ok: false, error: 'Percentage charge cannot exceed 100%.' };
        if (value === 0) return { ok: false, error: 'Percentage charge cannot be 0%.' };
      }
      if (chargeType === 'flat' && value === 0) {
        return { ok: false, error: 'Flat charge cannot be ₹0.' };
      }

      // ── Ensure pricing envelope exists ─────────────────────────────────
      if (!session.pricing) {
        session.pricing = {
          subtotal      : session.subtotal || 0,
          discount      : 0,
          discountType  : null,
          discountValue : 0,
          chargesTotal  : 0,
          charges       : [],
          tax           : session.gst || 0,
          finalTotal    : session.amount || 0,
        };
      }
      if (!Array.isArray(session.pricing.charges)) {
        session.pricing.charges = [];
      }

      // ── Compute flat-equivalent amount for this charge ──────────────────
      var gstRate    = TableSessionManager.GST_RATE || GST_RATE || 0.05;
      var discAmt    = session.pricing.discount || 0;
      var postDisc   = Math.max(0, (session.subtotal || 0) - discAmt);
      var computedAmt = 0;
      if (chargeType === 'percent') {
        computedAmt = Math.round(postDisc * (value / 100) * 100) / 100;
      } else {
        computedAmt = Math.round(value * 100) / 100;
      }

      // ── Build charge record ─────────────────────────────────────────────
      var charge = {
        id         : 'tf_chg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        label      : label,
        chargeType : chargeType,
        value      : value,
        amount     : computedAmt,
        note       : note,
        appliedAt  : new Date().toISOString(),
        removed    : false,
      };

      session.pricing.charges.push(charge);

      // ── Recompute full pricing pipeline ────────────────────────────────
      var envelope       = _buildPricingWithCharges(session);
      session.pricing    = envelope;
      session.finalTotal = envelope.finalTotal;

      // ── Timeline event ──────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type      : 'charge_applied',
        at        : new Date().toISOString(),
        chargeId  : charge.id,
        label     : label,
        chargeType: chargeType,
        value     : value,
        amount    : charge.amount,
        note      : note || ('Charge added: ' + label + ' (' + (chargeType === 'percent' ? value + '%' : '₹' + value) + ')'),
        finalTotal: envelope.finalTotal,
      });

      session.updatedAt = new Date().toISOString();
      _write(session);

      _emit('CHARGE_APPLIED', {
        tableId   : tableId,
        charge    : charge,
        pricing   : session.pricing,
        finalTotal: envelope.finalTotal,
      });

      console.log('[TableSession][7E.6.3] saveCharge ✅', tableId,
        '→', label, chargeType === 'percent' ? value + '%' : '₹' + value,
        '| computedAmt ₹' + computedAmt, '| finalTotal ₹' + envelope.finalTotal);
      return { ok: true, session: session, charge: charge };
    },

    /**
     * Remove (soft-delete) a charge by its id.
     * The charge record is marked removed:true (audit trail preserved).
     * Pricing pipeline is recomputed.
     *
     * @param {string} tableId
     * @param {string} chargeId  — charge.id returned from saveCharge
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    removeCharge: function (tableId, chargeId) {
      var session = _read(tableId);
      if (!session) {
        return { ok: false, error: 'No session found for ' + tableId };
      }
      if (!session.pricing || !Array.isArray(session.pricing.charges)) {
        return { ok: false, error: 'No charges found for ' + tableId };
      }

      var charge = null;
      for (var i = 0; i < session.pricing.charges.length; i++) {
        if (session.pricing.charges[i].id === chargeId && !session.pricing.charges[i].removed) {
          charge = session.pricing.charges[i];
          break;
        }
      }
      if (!charge) {
        return { ok: false, error: 'Charge not found or already removed: ' + chargeId };
      }

      // Soft-delete
      charge.removed   = true;
      charge.removedAt = new Date().toISOString();

      // Recompute full pipeline
      var envelope       = _buildPricingWithCharges(session);
      session.pricing    = envelope;
      session.finalTotal = envelope.finalTotal;

      // Timeline
      if (!Array.isArray(session.history)) session.history = [];
      session.history.push({
        type      : 'charge_removed',
        at        : new Date().toISOString(),
        chargeId  : chargeId,
        label     : charge.label,
        note      : 'Charge removed: ' + charge.label,
        finalTotal: envelope.finalTotal,
      });

      session.updatedAt = new Date().toISOString();
      _write(session);

      _emit('CHARGE_REMOVED', {
        tableId   : tableId,
        chargeId  : chargeId,
        pricing   : session.pricing,
        finalTotal: envelope.finalTotal,
      });

      console.log('[TableSession][7E.6.3] removeCharge ✅', tableId,
        '→ removed:', charge.label, '| finalTotal ₹' + envelope.finalTotal);
      return { ok: true, session: session };
    },

    /**
     * Return the list of active (non-removed) charges for a table.
     * Safe to call even when no session / no pricing envelope exists.
     *
     * @param {string} tableId
     * @returns {Array} active charge objects (empty array if none)
     */
    getCharges: function (tableId) {
      var session = _read(tableId);
      if (!session || !session.pricing || !Array.isArray(session.pricing.charges)) {
        return [];
      }
      return session.pricing.charges.filter(function (c) { return c && !c.removed; });
    },

    // ─────────────────────────────────────────────────────────────────────────
    //  Phase 7E.7.2 — INDEPENDENT SPLIT SETTLEMENT TRACKING
    //
    //  Each split bill (equal or item-based) maintains its own payment lifecycle:
    //    PENDING  → no payment recorded
    //    PARTIAL  → partial payment recorded, remaining > 0
    //    PAID     → fully settled (remaining ≤ 0.01)
    //
    //  Split bill schema extension (written to session.splitBills[] or
    //  session.splitPayments[]):
    //    {
    //      label     : 'Bill A'
    //      total     : number        — grand total for this split (with GST)
    //      paid      : number        — total collected so far
    //      remaining : number        — total - paid
    //      status    : 'PENDING' | 'PARTIAL' | 'PAID'
    //      payments  : [{ method, amount, at, by }]   — immutable log
    //    }
    //
    //  TABLE SETTLEMENT RULE:
    //    session.status → 'paid'   ONLY when ALL split bills are PAID
    //
    //  SAFETY RULES enforced here:
    //    • Over-payment blocked per split bill
    //    • Table closure blocked until all split bills are PAID
    //    • payments[] is append-only (never mutated after write)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Initialise or upgrade split bills with full independent settlement tracking.
     * Called automatically by saveSplitBillPayment() if needed, but may be
     * called explicitly after confirmSplit() / confirmItemSplit() to attach
     * the payment lifecycle to the newly-created split structures.
     *
     * Works for both splitPayments[] (equal split) and splitBills[] (item split).
     *
     * @param {string} tableId
     * @returns {{ ok:boolean, session?:Object, error?:string }}
     */
    initSplitSettlement: function (tableId) {
      var session = _read(tableId);
      if (!session) {
        return { ok: false, error: 'No session found for ' + tableId };
      }

      var changed = false;

      // ── Equal split (session.splitPayments) ───────────────────────────────
      if (Array.isArray(session.splitPayments) && session.splitPayments.length > 0) {
        session.splitPayments = session.splitPayments.map(function (sp) {
          var upgraded = Object.assign({}, sp);
          // Attach settlement tracking fields if missing
          if (typeof upgraded.total     !== 'number') upgraded.total     = Number(upgraded.amount) || 0;
          if (typeof upgraded.paid      !== 'number') upgraded.paid      = 0;
          if (typeof upgraded.remaining !== 'number') upgraded.remaining = upgraded.total;
          if (!Array.isArray(upgraded.payments))      upgraded.payments  = [];
          // Set status from existing 'paid' boolean OR derive from amounts
          if (!upgraded.status) {
            if (upgraded.paid === true) {
              // Legacy boolean → migrate
              upgraded.paid      = upgraded.total;
              upgraded.remaining = 0;
              upgraded.status    = 'PAID';
            } else {
              upgraded.paid      = upgraded.paid   || 0;
              upgraded.remaining = Math.max(0, Math.round((upgraded.total - upgraded.paid) * 100) / 100);
              upgraded.status    = upgraded.remaining <= 0.01 ? 'PAID'
                                 : upgraded.paid > 0          ? 'PARTIAL' : 'PENDING';
            }
          }
          changed = true;
          return upgraded;
        });
      }

      // ── Item split (session.splitBills) ───────────────────────────────────
      if (Array.isArray(session.splitBills) && session.splitBills.length > 0) {
        session.splitBills = session.splitBills.map(function (sb) {
          var upgraded = Object.assign({}, sb);
          if (typeof upgraded.total     !== 'number') upgraded.total     = Number(upgraded.total) || 0;
          if (typeof upgraded.paid      !== 'number') upgraded.paid      = 0;
          if (typeof upgraded.remaining !== 'number') upgraded.remaining = upgraded.total;
          if (!Array.isArray(upgraded.payments))      upgraded.payments  = [];
          if (!upgraded.status) {
            if (upgraded.paid === true) {
              upgraded.paid      = upgraded.total;
              upgraded.remaining = 0;
              upgraded.status    = 'PAID';
            } else {
              upgraded.paid      = upgraded.paid   || 0;
              upgraded.remaining = Math.max(0, Math.round((upgraded.total - upgraded.paid) * 100) / 100);
              upgraded.status    = upgraded.remaining <= 0.01 ? 'PAID'
                                 : upgraded.paid > 0          ? 'PARTIAL' : 'PENDING';
            }
          }
          changed = true;
          return upgraded;
        });
      }

      if (changed) {
        session.splitSettlementVersion = '7E.7.2';
        _write(session);
        console.log('[TableSession][7E.7.2] initSplitSettlement ✅', tableId,
          '| splitPayments:', (session.splitPayments || []).length,
          '| splitBills:', (session.splitBills || []).length);
      }

      return { ok: true, session: session };
    },

    /**
     * Phase 7E.7.2 — Record a payment against one split bill.
     *
     * Supports both equal-split (splitPayments) and item-split (splitBills).
     *
     * @param {string} tableId
     * @param {Object} opts
     *   @param {number}  opts.billIndex   — 0-based index into the split array
     *   @param {string}  opts.splitType   — 'equal' | 'item'  (default: auto-detect)
     *   @param {string}  opts.method      — 'cash' | 'upi' | 'card' | 'wallet' | 'loyalty'
     *   @param {number}  opts.amount      — amount for this leg
     *   @param {string}  [opts.settledBy] — staff name
     *   @param {string}  [opts.note]      — free-text note
     * @returns {{ ok:boolean, session?:Object, bill?:Object, allSettled?:boolean, error?:string }}
     */
    saveSplitBillPayment: function (tableId, opts) {
      opts = opts || {};
      var session = _read(tableId);
      if (!session) {
        return { ok: false, error: 'No session found for ' + tableId };
      }

      // ── Determine which array to work with ────────────────────────────────
      var splitType = opts.splitType;
      if (!splitType) {
        // Auto-detect
        if (Array.isArray(session.splitBills)    && session.splitBills.length)    splitType = 'item';
        else if (Array.isArray(session.splitPayments) && session.splitPayments.length) splitType = 'equal';
        else return { ok: false, error: 'No split bills found for ' + tableId + '. Run initSplitSettlement() first.' };
      }

      var splitArr = splitType === 'item' ? session.splitBills : session.splitPayments;
      if (!Array.isArray(splitArr) || !splitArr.length) {
        return { ok: false, error: 'No ' + splitType + ' split array found for ' + tableId };
      }

      var billIndex = Number(opts.billIndex);
      if (isNaN(billIndex) || billIndex < 0 || billIndex >= splitArr.length) {
        return { ok: false, error: 'billIndex ' + opts.billIndex + ' is out of range (0–' + (splitArr.length - 1) + ').' };
      }

      // ── Ensure settlement tracking fields are present (lazy init) ─────────
      var bill = splitArr[billIndex];
      if (!bill.status || typeof bill.paid !== 'number' || !Array.isArray(bill.payments)) {
        var initResult = this.initSplitSettlement(tableId);
        if (!initResult.ok) return { ok: false, error: initResult.error };
        session  = initResult.session;
        splitArr = splitType === 'item' ? session.splitBills : session.splitPayments;
        bill     = splitArr[billIndex];
      }

      // ── Guard: already fully paid ─────────────────────────────────────────
      if (bill.status === 'PAID') {
        return { ok: false, error: bill.label + ' is already fully settled.' };
      }

      // ── Validate input amount ─────────────────────────────────────────────
      var payAmount = Math.round((Number(opts.amount) || 0) * 100) / 100;
      if (payAmount <= 0) {
        return { ok: false, error: 'Payment amount must be greater than 0.' };
      }
      // Safety: prevent over-payment
      var wouldPay = Math.round((bill.paid + payAmount) * 100) / 100;
      if (wouldPay > bill.total + 0.01) {
        return {
          ok: false,
          error: 'Payment ₹' + payAmount + ' would exceed ' + bill.label + ' total ₹' + bill.total
               + ' (already paid ₹' + bill.paid + ', remaining ₹' + bill.remaining + ').',
        };
      }

      // ── Append payment leg (immutable log) ────────────────────────────────
      var now = Date.now();
      var leg = {
        method    : opts.method    || 'cash',
        amount    : payAmount,
        at        : now,
        by        : opts.settledBy || '',
        note      : opts.note      || '',
      };
      bill.payments.push(leg);

      // ── Recalculate bill totals ────────────────────────────────────────────
      bill.paid      = Math.round(bill.payments.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0) * 100) / 100;
      bill.remaining = Math.max(0, Math.round((bill.total - bill.paid) * 100) / 100);
      bill.status    = bill.remaining <= 0.01 ? 'PAID'
                     : bill.paid > 0          ? 'PARTIAL' : 'PENDING';

      // ── Timeline event ────────────────────────────────────────────────────
      if (!Array.isArray(session.history)) session.history = [];
      var isFullySettled = (bill.status === 'PAID');
      session.history.push({
        type      : isFullySettled ? 'split_bill_settled' : 'split_bill_partial',
        splitType : splitType,
        billIndex : billIndex,
        billLabel : bill.label,
        method    : leg.method,
        amount    : payAmount,
        paidSoFar : bill.paid,
        remaining : bill.remaining,
        billTotal : bill.total,
        at        : now,
        by        : opts.settledBy || '',
        note      : isFullySettled
          ? (bill.label + ' fully settled: ₹' + bill.paid + ' via ' + leg.method)
          : (bill.label + ' partial: ₹' + bill.paid + ' of ₹' + bill.total + ' (₹' + bill.remaining + ' remaining)'),
      });

      // ── Check if ALL split bills are now PAID ─────────────────────────────
      var allSettled = splitArr.every(function (b) { return b.status === 'PAID'; });

      // ── TABLE SETTLEMENT RULE: only mark session paid when all split bills settled ──
      if (allSettled) {
        session.status        = 'paid';
        session.paymentStatus = 'paid';
        session.settledAt     = now;
        session.settledBy     = opts.settledBy || '';

        // Synthesise top-level paidAmount from all split bills
        session.paidAmount = Math.round(
          splitArr.reduce(function (s, b) { return s + (b.paid || 0); }, 0) * 100
        ) / 100;

        session.history.push({
          type       : 'settlement_complete',
          splitType  : splitType,
          splitCount : splitArr.length,
          paidAmount : session.paidAmount,
          at         : now,
          by         : opts.settledBy || '',
          note       : 'All ' + splitArr.length + ' split bills settled — table closed.',
        });

        _emit('TABLE_STATUS_CHANGED', { tableId: tableId, status: 'paid' });
        _emit('PAYMENT_SUCCESS', {
          tableId    : tableId,
          splitType  : splitType,
          splitCount : splitArr.length,
          amount     : session.paidAmount,
        });
        // Phase 7E.7.2 — Broadcast full settlement to all tabs/panels
        _emit('SPLIT_SETTLEMENT_COMPLETE', {
          tableId    : tableId,
          splitType  : splitType,
          splitCount : splitArr.length,
          paidAmount : session.paidAmount,
          settledAt  : now,
          settledBy  : opts.settledBy || '',
        });
      } else {
        // Partial settlement — emit per-bill progress
        _emit('SPLIT_BILL_PAYMENT', {
          tableId   : tableId,
          splitType : splitType,
          billIndex : billIndex,
          billLabel : bill.label,
          status    : bill.status,
          paid      : bill.paid,
          remaining : bill.remaining,
          total     : bill.total,
        });
      }

      _write(session);

      console.log('[TableSession][7E.7.2] saveSplitBillPayment', tableId,
        '|', bill.label, '→', bill.status,
        '| paid ₹' + bill.paid, '| remaining ₹' + bill.remaining,
        allSettled ? '| 🎉 ALL SETTLED' : '');

      return {
        ok         : true,
        session    : session,
        bill       : bill,
        allSettled : allSettled,
        remaining  : bill.remaining,
      };
    },

    /**
     * Phase 7E.7.2 — Get split settlement summary for the UI.
     * Returns state of every split bill + table-level settlement readiness.
     *
     * @param {string} tableId
     * @returns {Object|null}
     *   {
     *     splitType    : 'equal' | 'item' | null,
     *     bills        : [{ label, total, paid, remaining, status, payments[] }],
     *     allSettled   : boolean,
     *     totalBilled  : number,
     *     totalPaid    : number,
     *     totalRemaining: number,
     *   }
     */
    getSplitSettlementSummary: function (tableId) {
      var session = _read(tableId);
      if (!session) return null;

      var splitType = null;
      var splitArr  = null;

      if (Array.isArray(session.splitBills) && session.splitBills.length) {
        splitType = 'item';
        splitArr  = session.splitBills;
      } else if (Array.isArray(session.splitPayments) && session.splitPayments.length) {
        splitType = 'equal';
        splitArr  = session.splitPayments;
      }

      if (!splitArr) return null;

      // Normalise so every bill has settlement fields (non-destructive read)
      var bills = splitArr.map(function (b) {
        var total     = typeof b.total === 'number' ? b.total : (Number(b.amount) || 0);
        var paid      = typeof b.paid  === 'number' && b.paid !== true ? b.paid : 0;
        var remaining = Math.max(0, Math.round((total - paid) * 100) / 100);
        var status    = b.status || (remaining <= 0.01 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING');
        return {
          label    : b.label || ('Bill ' + (splitArr.indexOf(b) + 1)),
          total    : total,
          paid     : paid,
          remaining: remaining,
          status   : status,
          payments : Array.isArray(b.payments) ? b.payments.slice() : [],
          // item-split only extras
          items    : Array.isArray(b.items) ? b.items : undefined,
        };
      });

      var totalBilled    = Math.round(bills.reduce(function (s, b) { return s + b.total; }, 0) * 100) / 100;
      var totalPaid      = Math.round(bills.reduce(function (s, b) { return s + b.paid;  }, 0) * 100) / 100;
      var totalRemaining = Math.max(0, Math.round((totalBilled - totalPaid) * 100) / 100);
      var allSettled     = bills.every(function (b) { return b.status === 'PAID'; });

      return {
        splitType     : splitType,
        bills         : bills,
        allSettled    : allSettled,
        totalBilled   : totalBilled,
        totalPaid     : totalPaid,
        totalRemaining: totalRemaining,
      };
    },

    /**
     * Phase 7E.7.2 — Safety guard: can the table be closed / cleared?
     * Returns { ok:true } only when all split bills are PAID (or no split exists).
     * Use this before clearTable() / close() to prevent premature closure.
     *
     * @param {string} tableId
     * @returns {{ ok:boolean, reason?:string, unsettledBills?:string[] }}
     */
    canCloseTable: function (tableId) {
      var summary = this.getSplitSettlementSummary(tableId);
      if (!summary) return { ok: true };  // no split — standard settlement rules apply

      if (summary.allSettled) return { ok: true };

      var unsettled = summary.bills
        .filter(function (b) { return b.status !== 'PAID'; })
        .map(function (b) { return b.label + ' (' + b.status + ' — ₹' + b.remaining + ' remaining)'; });

      return {
        ok            : false,
        reason        : 'Cannot close table — ' + unsettled.length + ' split bill(s) not yet settled.',
        unsettledBills: unsettled,
      };
    },

  }; // end TableSessionManager

  // ── Expose ────────────────────────────────────────────────────────────────
  global.TableSessionManager = TableSessionManager;
  console.log('[TableSession] ✅ TableSessionManager ready. Phase 7E.7.2 — Independent Split Settlement.');

})(window);

/* ── staff-manager.js ── */
/**
 * staff-manager.js — Centralized Staff Data Provider
 * NextGenAutomations POS — Phase 7E.1.1
 *
 * ARCHITECTURE:
 *   This is the SINGLE SOURCE OF TRUTH for all staff data.
 *   No other file should hardcode staff names or maintain its own staff arrays.
 *
 * FUTURE INTEGRATION:
 *   When Settings → Staff Management is built, replace the _loadFromSettings()
 *   method body to read from the settings API/localStorage instead of the
 *   default seed data. All consumers (counter, table view, reports) will
 *   automatically pick up the real data without any changes.
 *
 * CONSUMER INTERFACE (stable — do not change method signatures):
 *   StaffManager.getActiveWaiters()     → [{id, name, role, active}]
 *   StaffManager.getAll()               → all staff regardless of role/status
 *   StaffManager.getById(id)            → single staff object or null
 *   StaffManager.isReady()              → boolean
 *   StaffManager.onReady(fn)            → call fn when data is available
 *   StaffManager.reload()               → force reload from settings store
 */

'use strict';

(function (global) {

  /* ── Storage key ───────────────────────────────────────────────────────── */
  var STORAGE_KEY = 'tf_staff_list';

  /* ── Role constants ────────────────────────────────────────────────────── */
  var ROLES = {
    WAITER   : 'waiter',
    CAPTAIN  : 'captain',
    CASHIER  : 'cashier',
    MANAGER  : 'manager',
  };

  /* ── Internal state ────────────────────────────────────────────────────── */
  var _staff    = [];       // full staff list
  var _ready    = false;    // true once first load completes
  var _callbacks = [];      // queued onReady callbacks

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Load from Settings store (or seed defaults)                   */
  /* ──────────────────────────────────────────────────────────────────────── */

  /**
   * _loadFromSettings()
   *
   * Primary data source for Phase 7E.1.1.
   *
   * UPGRADE PATH:
   *   When Settings → Staff Management ships, this function will call the
   *   settings API (e.g. GET /api/staff?active=true) and return real data.
   *   Until then it reads from localStorage['tf_staff_list'] which the
   *   Settings UI will write to.
   *
   *   If no settings data exists yet, we return an EMPTY array (not hardcoded
   *   names) so the UI shows a "No staff configured" empty state instead of
   *   fake data in production.
   *
   *   DURING DEVELOPMENT / DEMO: populate via the browser console:
   *     StaffManager.seedDemo()
   */
  function _loadFromSettings() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn('[StaffManager] Failed to parse localStorage staff list:', e);
    }
    // No settings data yet — return empty. Staff must be configured via
    // Settings → Staff Management (or StaffManager.seedDemo() in dev).
    return [];
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Normalise a staff record                                       */
  /* ──────────────────────────────────────────────────────────────────────── */

  function _normalise(record) {
    return {
      id     : String(record.id   || record.staffId || ''),
      name   : String(record.name || ''),
      role   : String(record.role || ROLES.WAITER).toLowerCase(),
      active : record.active !== false, // default true
      phone  : record.phone  || '',
      avatar : record.avatar || '',     // future: profile image URL
    };
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PRIVATE: Resolve ready state and flush callbacks                        */
  /* ──────────────────────────────────────────────────────────────────────── */

  function _markReady() {
    _ready = true;
    _callbacks.forEach(function (fn) {
      try { fn(_staff); } catch (e) {}
    });
    _callbacks = [];
  }

  /* ──────────────────────────────────────────────────────────────────────── */
  /*  PUBLIC API                                                               */
  /* ──────────────────────────────────────────────────────────────────────── */

  var StaffManager = {

    ROLES: ROLES,

    /**
     * reload()
     * Re-reads staff from the settings store.
     * Call this after the Settings → Staff Management page saves new data.
     */
    reload: function () {
      var raw = _loadFromSettings();
      _staff  = raw.map(_normalise);
      _markReady();
      console.log('[StaffManager] Loaded', _staff.length, 'staff records.');
      return _staff;
    },

    /**
     * isReady()
     * Returns true once the first load has completed.
     */
    isReady: function () { return _ready; },

    /**
     * onReady(fn)
     * Calls fn immediately if already ready, otherwise queues it.
     */
    onReady: function (fn) {
      if (_ready) { try { fn(_staff); } catch (e) {} }
      else         { _callbacks.push(fn); }
    },

    /**
     * getAll()
     * Returns every staff record regardless of role or active status.
     */
    getAll: function () { return _staff.slice(); },

    /**
     * getActiveWaiters()
     * Returns staff who are active AND have a waiter-compatible role.
     * Waiter-compatible = waiter | captain (captains can take tables too).
     *
     * This is the primary method used by the counter waiter selector.
     */
    getActiveWaiters: function () {
      return _staff.filter(function (s) {
        return s.active && (s.role === ROLES.WAITER || s.role === ROLES.CAPTAIN);
      });
    },

    /**
     * getById(id)
     * Looks up a single staff member by id. Returns null if not found.
     */
    getById: function (id) {
      return _staff.find(function (s) { return s.id === String(id); }) || null;
    },

    /* ── Settings Integration Helpers ─────────────────────────────────── */

    /**
     * save(staffArray)
     * Writes a full staff list to the settings store.
     * Called by Settings → Staff Management when saving.
     */
    save: function (staffArray) {
      try {
        var normalised = staffArray.map(_normalise);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(normalised));
        _staff = normalised;
        console.log('[StaffManager] Saved', _staff.length, 'staff records to settings store.');
        // Broadcast so any open counter/table tab picks up the update
        try {
          if (typeof eventBus !== 'undefined' && eventBus.emit) {
            eventBus.emit('STAFF_UPDATED', { count: _staff.length });
          }
        } catch (e) {}
        return true;
      } catch (e) {
        console.error('[StaffManager] save() failed:', e);
        return false;
      }
    },

    /**
     * seedDemo()
     * DEVELOPMENT / DEMO USE ONLY.
     * Populates the settings store with example staff so the waiter
     * selector is usable before Settings → Staff Management is built.
     *
     * Usage from browser console:
     *   StaffManager.seedDemo()
     *
     * To clear and start fresh:
     *   StaffManager.clear()
     */
    seedDemo: function () {
      console.warn('[StaffManager] seedDemo() called — FOR DEVELOPMENT USE ONLY.');
      var demo = [
        { id: 'w1', name: 'Waiter 1', role: 'waiter',  active: true },
        { id: 'w2', name: 'Waiter 2', role: 'waiter',  active: true },
        { id: 'w3', name: 'Waiter 3', role: 'waiter',  active: true },
        { id: 'c1', name: 'Captain 1', role: 'captain', active: true },
      ];
      this.save(demo);
      this.reload();
      console.log('[StaffManager] Demo data seeded. Call StaffManager.getActiveWaiters() to verify.');
    },

    /**
     * clear()
     * Removes all staff data from the settings store.
     * Useful during development / testing.
     */
    clear: function () {
      localStorage.removeItem(STORAGE_KEY);
      _staff = [];
      _ready = true;
      console.log('[StaffManager] Staff list cleared.');
    },

  };

  /* ── Auto-init on script load ─────────────────────────────────────────── */
  StaffManager.reload();

  /* ── Listen for cross-tab settings updates ────────────────────────────── */
  window.addEventListener('storage', function (e) {
    if (e.key === STORAGE_KEY) {
      console.log('[StaffManager] Settings store updated from another tab — reloading.');
      StaffManager.reload();
    }
  });

  /* ── Expose globally ──────────────────────────────────────────────────── */
  global.StaffManager = StaffManager;

})(window);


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

  console.log(
    '[RoleRegistry] ✅ Phase 7F.3.1/7F.3.2/7F.3.5 — Role Engine: Central Registry loaded. ' +
    ROLE_REGISTRY.length + ' roles registered: ' +
    ROLE_REGISTRY.map(function(r) { return r.icon + ' ' + r.label + ' (h:' + r.hierarchy + ', scope:' + (r.runtimeScope||'restaurant') + ', target:' + (r.runtimeTarget||'services') + ')'; }).join(' | ')
  );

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


/* ── current-staff.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/current-staff.js — NextGenAutomations POS
//  Phase 7F.3.3 — Runtime Operator Identity
//
//  WHAT THIS FILE IS:
//    The single source of truth for the currently logged-in operator's
//    identity at runtime. Reads from the active session (auth.js / localStorage)
//    and exposes a stable, null-safe operator object to every POS module.
//
//    Consumed by:
//      • operator-chip.js  — navbar identity chip
//      • activity-logger.js— audit log operator injection
//      • permission-engine.js — current-user permission resolution
//      • login.js          — post-login operator mapping
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an auth layer — does not perform logins or verify tokens
//    ✗ Not a permission engine — use PermissionEngine.can() for access checks
//    ✗ Does not write to localStorage — read-only view of the active session
//
//  LOAD ORDER:
//    1. auth.js                (creates TF_ROLE_CONTEXT, saveSession)
//    2. role-registry.js       (role metadata, RoleRegistry)
//    3. current-staff.js       ← this file
//    4. operator-chip.js / activity-logger.js / permission-engine.js
//
//  OPERATOR OBJECT SHAPE:
//    {
//      id         : string   — userId from the POS session
//      name       : string   — fullName or userId (display name)
//      role       : string   — normalized role id ('cashier', 'manager', …)
//      avatar     : string   — profile image URL or '' (future)
//      source     : string   — where the identity was resolved from
//      mapped     : boolean  — true when a StaffManager record was matched
//      restaurantId: string  — restaurant scope of the session
//    }
//
//  PUBLIC API:
//    CurrentStaff.get()           → operator object | null
//    CurrentStaff.resolve(force)  → operator object | null  (re-read from session)
//    CurrentStaff.isLoggedIn()    → boolean
//    CurrentStaff.onReady(fn)     → call fn when operator resolves; immediate if already ready
//    CurrentStaff.invalidate()    → clear cached operator (e.g. after role change)
//
//  STABILITY (Phase 7F.3.8):
//    • Listens for tf:role:invalidated to auto-refresh operator context
//    • Listens for storage events (cross-tab session changes)
//    • onReady callbacks are flushed once and never leak
//    • Returns null for guests / unauthenticated sessions — never throws
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Internal state ───────────────────────────────────────────────────────
  var _operator   = null;   // cached operator object
  var _ready      = false;  // true once first resolve completes
  var _callbacks  = [];     // onReady queue

  // ─── Safe localStorage reader ─────────────────────────────────────────────
  function _ls(key) {
    try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
  }
  function _lsJson(key) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (_) { return null; }
  }

  // ─── Normalize role ───────────────────────────────────────────────────────
  function _normRole(r) {
    if (typeof normalizeRole === 'function') return normalizeRole(r);
    return String(r || '').toLowerCase().trim();
  }

  // ─── Build operator from session ─────────────────────────────────────────
  function _buildFromSession() {
    // Prefer TF_ROLE_CONTEXT when auth.js is on the page
    var ctx = global.TF_ROLE_CONTEXT;
    if (ctx && typeof ctx.isLoggedIn === 'function' && ctx.isLoggedIn()) {
      var role = ctx.role ? ctx.role() : '';
      if (!role) return null;

      // Try to get display name from tf_user
      var u     = _lsJson('tf_user');
      var name  = (u && (u.fullName || u.name || u.userId)) || _ls('tf_user_id') || role;
      var id    = (u && (u.userId || u.id))                 || _ls('tf_user_id') || '';

      // Try to match a StaffManager record for richer display data
      var mapped = false;
      if (typeof StaffManager !== 'undefined') {
        var staffRecord = StaffManager.getById(id);
        if (staffRecord) {
          name   = staffRecord.name || name;
          mapped = true;
        }
      }

      return {
        id          : id,
        name        : name,
        role        : _normRole(role),
        avatar      : (u && u.avatar) || '',
        source      : 'session',
        mapped      : mapped,
        restaurantId: ctx.restaurantId ? ctx.restaurantId() : (_ls('tf_restaurant_id') || ''),
      };
    }

    // Fallback: read raw localStorage (when auth.js is absent)
    var rawRole = _normRole(_ls('role') || ((_lsJson('tf_user') || {}).role || ''));
    var token   = _ls('tf_token') || _ls('authToken');
    if (!rawRole || !token) return null;

    var u2    = _lsJson('tf_user');
    var name2 = (u2 && (u2.fullName || u2.name || u2.userId)) || _ls('tf_user_id') || rawRole;
    var id2   = (u2 && (u2.userId || u2.id))                  || _ls('tf_user_id') || '';

    return {
      id          : id2,
      name        : name2,
      role        : rawRole,
      avatar      : (u2 && u2.avatar) || '',
      source      : 'localStorage',
      mapped      : false,
      restaurantId: _ls('tf_restaurant_id'),
    };
  }

  // ─── Mark ready and flush callbacks ──────────────────────────────────────
  function _markReady() {
    _ready = true;
    var cbs = _callbacks.slice();
    _callbacks = [];
    cbs.forEach(function (fn) { try { fn(_operator); } catch (e) {} });
  }

  // ─── Public: resolve ─────────────────────────────────────────────────────

  /**
   * resolve(force)
   * Re-reads the operator from the active session.
   * force=true always re-reads; false uses cached value when ready.
   * Returns the operator object or null.
   */
  function resolve(force) {
    if (!force && _ready && _operator !== undefined) {
      return _operator;
    }
    _operator = _buildFromSession();
    _markReady();
    if (_operator) {
      console.log(
        '[CurrentStaff] ✅ Operator resolved — ' + _operator.name
        + ' (' + _operator.role + ')'
        + ' | mapped=' + _operator.mapped
        + ' | source=' + _operator.source
      );
    } else {
      console.log('[CurrentStaff] No active session — operator=null.');
    }
    return _operator;
  }

  /**
   * get()
   * Returns the currently cached operator object, or null if not logged in.
   * Safe to call at any time — never throws.
   */
  function get() {
    return _operator;
  }

  /**
   * isLoggedIn()
   * True when an operator has been resolved from an active session.
   */
  function isLoggedIn() {
    return !!_operator;
  }

  /**
   * onReady(fn)
   * Calls fn(operator) immediately if already resolved; otherwise queues it.
   * fn may receive null when the session is unauthenticated.
   */
  function onReady(fn) {
    if (_ready) { try { fn(_operator); } catch (e) {} }
    else         { _callbacks.push(fn); }
  }

  /**
   * invalidate()
   * 7F.3.8 — Clears the cached operator so the next get()/resolve() re-reads
   * from the session. Call after logout, role change, or session restoration.
   */
  function invalidate() {
    _operator = null;
    _ready    = false;
    console.log('[CurrentStaff] ♻️  Operator cache invalidated.');
  }

  // ─── 7F.3.8 — Stability hooks ─────────────────────────────────────────────

  // Re-resolve when auth.js signals a role change
  global.addEventListener('tf:role:invalidated', function () {
    console.log('[CurrentStaff] tf:role:invalidated — re-resolving operator.');
    invalidate();
    resolve(true);
  });

  // Re-resolve on cross-tab session changes (login / logout / role update)
  global.addEventListener('storage', function (e) {
    var watchKeys = ['tf_token', 'authToken', 'role', 'tf_user', 'tf_role'];
    if (watchKeys.indexOf(e.key) !== -1) {
      console.log('[CurrentStaff] Storage change detected (' + e.key + ') — re-resolving.');
      invalidate();
      resolve(true);
      if (typeof OperatorChip !== 'undefined') {
        OperatorChip.render();
      }
    }
  });

  // ─── Auto-resolve on DOMContentLoaded ────────────────────────────────────
  function _init() {
    resolve(true);
    // Notify OperatorChip if it's waiting
    if (typeof OperatorChip !== 'undefined') {
      OperatorChip.render();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    _init();
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.CurrentStaff = {
    get       : get,
    resolve   : resolve,
    isLoggedIn: isLoggedIn,
    onReady   : onReady,
    invalidate: invalidate,
  };

  console.log('[CurrentStaff] ✅ Phase 7F.3.3 — Runtime Operator Identity module loaded.');

}(window));
// ═══════════════════════════════════════════════════════════════════════════
//  Phase 7F.DISCOUNT.1 — Current Staff Runtime Stabilization
//  7F.DISCOUNT.1.6 — Add getRole() for PermissionEngine compatibility
//                    Add refreshDiscountRuntime() for session sync
// ═══════════════════════════════════════════════════════════════════════════

(function _patchCurrentStaff() {
  'use strict';

  var CS = window.CurrentStaff;
  if (!CS) {
    console.warn('[CurrentStaff 7F.DISCOUNT.1] Not found — patch aborted.');
    return;
  }

  // ── 7F.DISCOUNT.1.6 — Add getRole() convenience method ──────────────────
  // PermissionEngine._getCurrentRole() checks for CurrentStaff.getRole().
  // current-staff.js only had get(). Bridge the gap.
  CS.getRole = function () {
    var op = CS.get();
    return (op && op.role) ? op.role : '';
  };

  // ── 7F.DISCOUNT.1.6 — refreshDiscountRuntime() ───────────────────────────
  // Called after login / role-switch to sync the discount engine with the
  // newly resolved operator role — prevents wrong-role discount behavior.
  CS.refreshDiscountRuntime = function () {
    var op = CS.get();
    if (!op) { CS.resolve(true); op = CS.get(); }
    if (!op) return;

    // Sync PermissionEngine
    if (typeof PermissionEngine !== 'undefined' && typeof PermissionEngine._reResolve === 'function') {
      PermissionEngine._reResolve();
    }

    // Sync UIVisibility
    if (typeof UIVisibility !== 'undefined' && typeof UIVisibility.setRole === 'function') {
      UIVisibility.setRole(op.role);
    }

    // Reload DiscountPermissions config (in case settings changed)
    if (typeof DiscountPermissions !== 'undefined' && typeof DiscountPermissions.reload === 'function') {
      DiscountPermissions.reload();
    }

    console.log('[CurrentStaff 7F.DISCOUNT.1.6] Discount runtime synced for role:', op.role);
  };

  // ── 7F.DISCOUNT.1.6 — Auto-sync discount runtime on operator resolution ──
  var _originalMarkReady = CS.onReady;
  CS.onReady(function (operator) {
    if (operator) {
      // Defer slightly so all dependent modules are initialized
      setTimeout(function () {
        if (typeof CS.refreshDiscountRuntime === 'function') {
          CS.refreshDiscountRuntime();
        }
      }, 0);
    }
  });

  console.log('[CurrentStaff 7F.DISCOUNT.1] ✅ getRole() + refreshDiscountRuntime() added.');

}());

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

  console.log(
    '[PermissionRegistry] ✅ Phase 7F.4.1/7F.4.2 — Central Permission Registry loaded.\n'
    + '  Permissions: ' + TF_PERMISSION_REGISTRY.length + ' defined'
    + ' | Active: ' + PermissionRegistry.getActive().length
    + ' | Roles mapped: ' + Object.keys(TF_ROLE_PERMISSION_MAP).join(', ')
  );

  // 7F.5.7 — Notify RolePermissionMap that the authoritative permission registry
  // is now available. If RolePermissionMap loaded before permissions.js (out-of-order
  // script tags), trigger a re-resolve so it picks up TF_ROLE_PERMISSION_MAP.
  if (typeof RolePermissionMap !== 'undefined' && typeof RolePermissionMap.reResolve === 'function') {
    RolePermissionMap.reResolve();
    console.log('[PermissionRegistry 7F.5.7] Notified RolePermissionMap — re-resolve triggered.');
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
    console.log('[RolePermissionMap 7F.5.6] Custom role registered:', r, '| config:', JSON.stringify(config));
    // Re-resolve immediately so the new role is available
    _resolved = _resolveAll();
    console.log('[RolePermissionMap 7F.5.6] Permissions re-resolved after custom role registration.');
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
    console.log('[RolePermissionMap 7F.5.8] Full permission re-resolution complete.');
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
    console.log('[RolePermissionMap 7F.5.8] Re-resolved after tf:role:invalidated.');
  });

  // Re-resolve on cross-tab storage changes to role / token keys
  global.addEventListener('storage', function (e) {
    var watchKeys = ['role', 'tf_token', 'authToken', 'tf_user', 'tf_permissions'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolved = _resolveAll();
      console.log('[RolePermissionMap 7F.5.8] Re-resolved after storage change:', e.key);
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

  console.log(
    '[RolePermissionMap] ✅ Phase 7F.5 — Role-Permission Mapping System loaded.\n'
    + '  Source: ' + _source + '\n'
    + '  Roles resolved: ' + _roleCount + '\n'
    + '  Resolved map:\n'
    + Object.keys(_resolved).map(function (r) {
        var keys = Object.keys(_resolved[r]);
        return '    ' + r + ' (' + _getHierarchy(r) + '): ['
          + (keys.length > 6 ? keys.slice(0,6).join(', ') + '… +' + (keys.length-6) + ' more' : keys.join(', '))
          + ']';
      }).join('\n')
    + '\n  Sensitive permissions: ' + Array.from(SENSITIVE_PERMISSIONS).join(', ')
    + '\n  Custom roles registered: ' + Object.keys(CUSTOM_ROLE_MAP).length
    + '\n  ✔ 7F.5.3 Runtime resolution: RolePermissionMap.resolve(roleId)'
    + '\n  ✔ 7F.5.4 Hierarchical inheritance: main chain + isolated branches'
    + '\n  ✔ 7F.5.5 Sensitive protection: isSensitive() / getSensitive()'
    + '\n  ✔ 7F.5.6 Future roles: addCustomRole() — metadata-driven, zero rewrites'
    + '\n  ✔ 7F.5.7 Backward compat: getPermissionsForSession() bridges auth.js keys'
    + '\n  ✔ 7F.5.8 Stability: auto-reResolve on tf:role:invalidated + storage events'
  );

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
    console.log('[PERMISSION ENGINE] 7F.4.3 — Using centralized TF_ROLE_PERMISSION_MAP from permissions.js.');
  } else {
    // Fallback: inline map for backward-compat (when permissions.js not loaded)
    console.warn('[PERMISSION ENGINE] permissions.js not loaded — using inline fallback map. Load permissions.js before permission-engine.js for full 7F.4 features.');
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
      console.log('[PERMISSION CHECK] canRole called with empty role or permission → denied');
      return false;
    }

    // 7F.1G.5 — Platform roles (superadmin, platform_admin, platform_staff) have
    // zero POS permissions. They are not in _resolvedPermissions by design — the
    // permission engine covers only restaurant operational roles. Return false
    // immediately without logging a misleading "unknown role" message.
    if (_isPlatformRole(role)) {
      console.log(
        '[PERMISSION CHECK] role="' + role + '" perm="' + permission + '"'
        + ' → [ACCESS DENIED] Platform role has no POS permissions (7F.1G.5).'
      );
      return false;
    }

    var rolePerms = _resolvedPermissions[role];
    var result;

    if (!rolePerms) {
      // Unknown role — safe minimum: deny everything
      result = false;
      console.log(
        '[PERMISSION CHECK] role="' + role + '" perm="' + permission + '"'
        + ' → [ACCESS DENIED] Unknown role — safe minimum applied.'
      );
      return result;
    }

    result = !!rolePerms[permission];

    if (result) {
      console.log('[ACCESS GRANTED] role="' + role + '" has permission="' + permission + '"');
    } else {
      console.log('[ACCESS DENIED]  role="' + role + '" lacks permission="' + permission + '"');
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
        console.log('[PERMISSION ENGINE 7F.4.3] Bridge: "' + permission + '" → "' + bridged + '"');
        resolvedPerm = bridged;
      }
    } else if (typeof TF_PERMISSION_BRIDGE !== 'undefined' && TF_PERMISSION_BRIDGE[permission]) {
      resolvedPerm = TF_PERMISSION_BRIDGE[permission];
    }

    var role = _getCurrentRole();

    if (!role) {
      console.log(
        '[PERMISSION CHECK] perm="' + permission + '"'
        + ' → [ACCESS DENIED] No current role resolved.'
      );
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
        console.log(
          '[PERMISSION CHECK 7F.1G.5] perm="' + permission + '"'
          + ' → [ACCESS DENIED] Platform role "' + role + '" cannot exercise restaurant-runtime permission.'
        );
        return false;
      }
    }

    // 7F.4.2 — Active check: disabled permissions are always denied
    if (typeof PermissionRegistry !== 'undefined' && !PermissionRegistry.isActive(resolvedPerm)) {
      console.log('[PERMISSION CHECK] perm="' + resolvedPerm + '" is inactive — denied.');
      return false;
    }

    console.log('[PERMISSION CHECK] current role="' + role + '" checking permission="' + resolvedPerm + '"');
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
      console.log('[ACCESS GRANTED] requireOverride: "' + permission + '" granted — executing action.');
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
      console.log(
        '[PERMISSION CHECK] perm="' + permission + '" — denied for role="' + role + '"'
        + ' but override eligible. (Manager override modal — coming soon.)'
      );
      // FUTURE HOOK: launch manager PIN approval modal here
      // ManagerOverrideModal.show({ permission, role, callback });
      _showAccessDenied(actionLabel || permission, true /* overridePending */);
    } else {
      console.log('[ACCESS DENIED] requireOverride: "' + permission + '" — no override path available.');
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
    console.log('[PERMISSION ENGINE] addPermission: role="' + role + '" + "' + permission + '"');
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
      console.log('[PERMISSION ENGINE] removePermission: role="' + role + '" - "' + permission + '"');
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
    console.log(
      '[PERMISSION ENGINE] setRolePermissions: role="' + role + '" '
      + 'set to [' + permissionsArray.join(', ') + ']'
    );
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

    console.log('[ACCESS DENIED] UI shown:', msg);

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
      console.log('[PERMISSION ENGINE] Synced with UIVisibility layer.');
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
      console.log('[PERMISSION ENGINE 43.7-R2] ✅ Server toggles applied. Roles updated:', roles.join(', '));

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
        console.warn('[PERMISSION ENGINE 43.7-R2] reload() skipped — no token or base URL.');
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
        console.log('[PERMISSION ENGINE 43.7-R2] reload() complete. Version:', data.version);
      })
      .catch(function (err) {
        console.warn('[PERMISSION ENGINE 43.7-R2] reload() failed (keeping current permissions):', err.message);
      });
    },

    // Internals exposed for testing / debugging
    _resolvedPermissions : _resolvedPermissions,
    _getCurrentRole      : _getCurrentRole,

    // 7F.4.8 — Stability: force re-resolve (call after session restore)
    _reResolve: function () {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      console.log('[PERMISSION ENGINE 7F.4.8] Permissions re-resolved.');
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
      console.log('[PERMISSION ENGINE] Operator changed — permissions re-resolved.');
    });
  }

  // 7F.4.8 — Re-resolve permissions on session invalidation.
  // Prevents stale permission state after logout/role-switch/Electron restart.
  global.addEventListener('tf:role:invalidated', function () {
    _resolvedPermissions = _resolveWithInheritance();
    PermissionEngine._resolvedPermissions = _resolvedPermissions;
    console.log('[PERMISSION ENGINE 7F.4.8] Permissions re-resolved after role invalidation.');
  });

  // 7F.4.8 — Re-resolve on cross-tab session changes.
  global.addEventListener('storage', function (e) {
    var watchKeys = ['tf_token', 'authToken', 'role', 'tf_user', 'tf_role'];
    if (watchKeys.indexOf(e.key) !== -1) {
      _resolvedPermissions = _resolveWithInheritance();
      PermissionEngine._resolvedPermissions = _resolvedPermissions;
      console.log('[PERMISSION ENGINE 7F.4.8] Storage change (' + e.key + ') — permissions re-resolved.');
    }
  });

  // ─── Init log ─────────────────────────────────────────────────────────────

  var _roleCount   = Object.keys(_resolvedPermissions).length;
  var _totalPerms  = Object.keys(PERMISSIONS).length;

  console.log(
    '[PERMISSION ENGINE] ✅ Phase 7F.4.3/7F.4.4/7F.4.8 — Permission Engine loaded.\n'
    + '  Registry source: ' + (typeof TF_ROLE_PERMISSION_MAP !== 'undefined' ? 'permissions.js ✅' : 'inline fallback ⚠️') + '\n'
    + '  Roles: ' + Object.keys(_resolvedPermissions).join(', ') + '\n'
    + '  Permissions: ' + _totalPerms + ' constants defined\n'
    + '  Resolved maps:\n'
    + Object.keys(_resolvedPermissions).map(function (r) {
        return '    ' + r + ': [' + Object.keys(_resolvedPermissions[r]).join(', ') + ']';
      }).join('\n')
  );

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
    console.warn('[PermissionEngine 7F.DISCOUNT.1] Not found — patch aborted.');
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
      console.log('[PermissionEngine 7F.DISCOUNT.1.6] Re-resolved after session restore.');
    }
  });

  // ── 7F.DISCOUNT.1.6 — Re-resolve when discount rules are updated ─────────
  window.addEventListener('storage', function (e) {
    if (e.key === 'tf_restaurant_settings') {
      // Settings changed — role permissions may have changed
      if (typeof PE._reResolve === 'function') PE._reResolve();
    }
  });

  console.log('[PermissionEngine 7F.DISCOUNT.1] ✅ _getCurrentRole() patched. CurrentStaff.get() is now primary source.');

}());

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
      console.warn('[UIVisibility] Unknown feature: "' + feature + '"');
      return false;
    }

    // 7F.4.5 — Delegate to PermissionEngine when linked and permissionKey exists
    if (_permissionEngine && def.permissionKey) {
      var result = _permissionEngine.canRole(roleId, def.permissionKey);
      console.log(
        '[UIVisibility 7F.4.5] role=' + roleId + ' feature=' + feature
        + ' permKey=' + def.permissionKey
        + ' → ' + (result ? '✅ VISIBLE (PermissionEngine)' : '🚫 HIDDEN (PermissionEngine)')
      );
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

    console.log(
      '[UIVisibility ROLE CHECK] role=' + roleId + ' (' + roleHierarchy + ')'
      + ' feature=' + feature
      + ' minHierarchy=' + minRequired
      + ' → ' + (result ? '✅ VISIBLE' : '🚫 HIDDEN')
    );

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
    console.warn('[UIVisibility] canPermission called without PermissionEngine — returning false (safe).');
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
      console.log('[UIVisibility FEATURE ENABLED] mode=' + mode + ' el=' + (el.id || el.className.split(' ')[0] || el.tagName));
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
      console.log('[UIVisibility FEATURE HIDDEN] mode=' + mode + ' el=' + (el.id || el.className.split(' ')[0] || el.tagName));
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
      console.warn('[UIVisibility] applyToPage called with empty roleId — skipping.');
      return;
    }

    console.log('[UIVisibility] Applying visibility for role: ' + roleId);

    var elements = document.querySelectorAll('[data-feature], [data-feature-min-hierarchy]');
    console.log('[UIVisibility] Found ' + elements.length + ' controlled elements.');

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
    console.log('[UIVisibility] PermissionEngine linked (7F.1D.3).');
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
      console.log('[UIVisibility] Role changed after invalidation — reapplying for:', newRole);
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

  console.log(
    '[UIVisibility] ✅ Phase 7F.3.2.4/7F.3.2.5/7F.4.5 — UI Visibility Engine loaded. '
    + Object.keys(FEATURE_MAP).length + ' features registered. '
    + 'Hierarchy source: '
    + (typeof RolePriority  !== 'undefined' ? 'RolePriority ✅'  :
       typeof RoleRegistry  !== 'undefined' ? 'RoleRegistry ⚠️'  : 'fallback map ⚠️')
    + '. PermissionEngine: '
    + (_permissionEngine ? 'linked ✅' : 'not yet linked (call setPermissionEngine)')
    + '. Call UIVisibility.setRole(roleId) to apply.'
  );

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
    console.warn('[UIVisibility 7F.DISCOUNT.1] Not found — patch aborted.');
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

  console.log('[UIVisibility 7F.DISCOUNT.1] ✅ Settings-driven discount visibility applied.');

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
    console.log('[RuntimeRoleContext] TF_ROLE_CONTEXT already present (auth.js loaded). ✅');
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
      console.log('[RuntimeRoleContext] ♻️  Role context invalidated.');
      if (typeof global.dispatchEvent === 'function') {
        global.dispatchEvent(new CustomEvent('tf:role:invalidated'));
        global.dispatchEvent(new CustomEvent('tf:route:logout'));
      }
    },
  };

  global.TF_ROLE_CONTEXT  = _ctx;
  global._TF_ROLE_CONTEXT = _ctx;

  console.log(
    '[RuntimeRoleContext 7F.1G] ✅ Fallback TF_ROLE_CONTEXT built (auth.js not present).',
    'Role:', _getRole() || '(none)',
    '| Scope:', _ctx.runtimeScope(),
    '| Restaurant:', _ctx.restaurantId() || '(none)',
    '| Runtime:', _ctx.runtimeTarget()
  );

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

  console.log('[RuntimeRoleContext 7F.DISCOUNT.1] ✅ Discount runtime sync on invalidation applied.');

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
    console.warn('[RouteGuard] 🚫 Access denied — page:', page, '| reason:', reason, '| role:', _role());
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
      console.warn('[RouteGuard] ⚠️  No restaurantId in session — scope invalid.');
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
      console.warn('[RouteGuard] canAccess: unknown page "' + page + '" — allowing by default.');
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
        console.log(
          '[RouteGuard 7F.1G.6] canAccess page="' + page + '" role="' + r + '"'
          + ' → 🚫 DENY (platform role blocked from restaurant page)'
        );
        return false;
      }
      if (!_roleIsPlatform && _isSaPage) {
        // Restaurant role attempting to access the platform page — hard deny
        console.log(
          '[RouteGuard 7F.1G.6] canAccess page="' + page + '" role="' + r + '"'
          + ' → 🚫 DENY (restaurant role blocked from platform page)'
        );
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

    console.log(
      '[RouteGuard] canAccess page="' + page + '" role="' + r + '"(' + myH + ')'
      + ' minRequired=' + minH + ' → ' + (result ? '✅ ALLOW' : '🚫 DENY')
    );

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
      console.warn('[RouteGuard] 🔒 No active session — redirecting to login.');
      _fireDenied('no_session', page);
      _redirectToLogin(base);
      return;
    }

    // ── 1B. 7F.1H.1 — Inactivity timeout check ─────────────────────────────
    // Before trusting a restored session, verify the user hasn't been idle too long.
    // This catches browser-restored tabs and Electron restarts on shared terminals.
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
      console.warn('[RouteGuard 7F.1H.1] 🔒 Session expired due to inactivity — redirecting to login.');
      if (typeof clearSession === 'function') clearSession();
      _fireDenied('inactivity_timeout', page);
      _redirectToLogin(base);
      return;
    }

    var role = _role();

    if (!role) {
      console.warn('[RouteGuard] 🔒 Session has no role — redirecting to login.');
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
        console.warn('[RouteGuard] 🔒 Restaurant scope invalid — redirecting to login.');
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
      console.warn('[RouteGuard 7F.1G.6] 🚫 Restaurant role "' + role + '" blocked from platform page "' + page + '"');
      _fireDenied('cross_scope_denied', page);
      redirectHome(base);
      return;
    }

    if (_scopeFn && _isRestarantPage && _scopeFn(role)) {
      // Platform user trying to access restaurant operational page
      console.warn('[RouteGuard 7F.1G.6] 🚫 Platform role "' + role + '" blocked from restaurant page "' + page + '"');
      _fireDenied('cross_scope_denied', page);
      // Redirect platform users to superadmin panel
      global.location.replace(base + '/superadmin/superadmin.html');
      return;
    }

    // ── 3. Page-level access check ──────────────────────────────────────────
    if (page && !canAccess(page, role)) {
      console.warn('[RouteGuard] 🚫 Role "' + role + '" cannot access page "' + page + '" — redirecting home.');
      _fireDenied('page_denied', page);
      redirectHome(base);
      return;
    }

    // ── 4. Permission gate ──────────────────────────────────────────────────
    if (requiredPermission && !_can(requiredPermission)) {
      console.warn('[RouteGuard] 🚫 Permission "' + requiredPermission + '" denied for role "' + role + '".');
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

    console.log(
      '[RouteGuard] ✅ Access granted — page:', page || '(any)',
      '| role:', role,
      '| restaurantId:', _restaurantId() || '(superadmin/none)'
    );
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

    console.log('[RouteGuard] guardNav() applied for role: ' + role);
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
    console.warn('[RouteGuard] ♻️  Role invalidated — revalidating access...');
    var role = _role();
    if (!role || !_isLoggedIn()) {
      console.warn('[RouteGuard] Session gone after invalidation — redirecting to login.');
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
      console.warn('[RouteGuard] Visibility restore — session lost. Redirecting to login.');
      _redirectToLogin('..');
      return;
    }
    // 7F.1H.1 — Also check inactivity on tab restore (covers background tabs)
    if (typeof isSessionExpiredByInactivity === 'function' && isSessionExpiredByInactivity()) {
      console.warn('[RouteGuard 7F.1H.1] Visibility restore — session expired by inactivity. Redirecting to login.');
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
      console.warn('[RouteGuard] Token removed in another tab — redirecting to login.');
      _redirectToLogin('..');
      return;
    }
    // Restaurant changed in another tab — re-validate scope
    if (e.key === 'tf_restaurant_id' && e.oldValue && e.newValue && e.oldValue !== e.newValue) {
      console.warn(
        '[RouteGuard] Restaurant context changed cross-tab:',
        e.oldValue, '→', e.newValue, '— redirecting to login.'
      );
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
        console.warn(
          '[RouteGuard 7F.1G.8] Scope changed to platform in another tab (was restaurant).',
          'Revalidating session for restaurant page.'
        );
        _onRoleInvalidated();
      } else if (e.newValue === 'restaurant' && thisPageIsPlatform) {
        // Restaurant session started in another tab while this is a platform page.
        // Platform page manages its own auth — just log; do not disrupt.
        console.info(
          '[RouteGuard 7F.1G.8] Scope changed to restaurant in another tab.',
          'Platform page not affected — no action taken.'
        );
      } else {
        // General scope change (same type) — run role invalidation.
        console.warn(
          '[RouteGuard 7F.1G.8] Runtime scope changed cross-tab:',
          e.oldValue, '→', e.newValue, '— revalidating session.'
        );
        _onRoleInvalidated();
      }
    }
  });

  console.log(
    '[RouteGuard] ✅ Phase 7F.1H/7F.4.3 — Route Guard loaded.',
    '| Permission source: ' + (typeof PermissionEngine !== 'undefined' ? 'PermissionEngine ✅' : 'TF_AUTH fallback ⚠️'),
    '| Pages configured:', Object.keys(PAGE_ROLES).join(', '),
    '| Role:', _role() || '(not loaded yet)',
    '| Logged in:', _isLoggedIn(),
    '| Inactivity watcher: use startInactivityWatcher() on runtime pages'
  );

}(window));

/* ── table-manager.js ── */
/**
 * table-manager.js — Shared Table State Engine
 * NextGenAutomations POS — Phase 7F.3 (Dynamic Table System)
 *
 * Responsibilities:
 *  - Load & cache table data from tf_restaurant_settings.tables (sole source of truth)
 *  - Self-bootstrap DEFAULT_TABLES (T1–T4) when no config exists yet
 *  - Track table states and timers
 *  - Broadcast updates via EventBus (if available)
 *  - Auto-refresh every 15 seconds
 *
 * No migration layer. No hardcoded MOCK_TABLES.
 * All floors and tables are configured exclusively through Settings → Tables.
 */

(function (global) {
  'use strict';

  // ── Constants ──────────────────────────────────────────────
  const REFRESH_INTERVAL_MS = 15000;
  const STORAGE_KEY_TABLES  = 'tf_tables_state';
  const API_ENDPOINT        = '/api/tables'; // future backend

  // ── Status definitions ─────────────────────────────────────
  const STATUS = {
    AVAILABLE : 'available',
    RUNNING   : 'running',
    KOT_SENT  : 'kot_sent',
    PRINTED   : 'printed',
    PAID      : 'paid',
    PENDING   : 'pending',   // payment pending
    RESERVED  : 'reserved',
    ON_HOLD   : 'on_hold',   // Phase 7E.4 — intentional operational suspension
  };

  // ── Safe defaults (written to tf_restaurant_settings if no config exists) ─
  // MOCK_TABLES removed. Dynamic config from tf_restaurant_settings is the
  // sole source of truth. These minimal defaults bootstrap a brand-new install.
  const DEFAULT_TABLES = [
    { id: 'T1', name: 'T1', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T2', name: 'T2', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T3', name: 'T3', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
    { id: 'T4', name: 'T4', capacity: 4, type: 'dinein', floor: 'Ground Floor', active: true },
  ];

  // ── Tenant-isolated localStorage helpers ───────────────────
  // Mirrors StorageManager._key() from settings.js exactly so that
  // table-manager reads from the same keyed slot that settings writes to.
  function _getRid() {
    try {
      var rid = localStorage.getItem('tf_restaurant_id') || '';
      if (!rid) {
        var u = JSON.parse(localStorage.getItem('tf_user') || '{}');
        rid = u.restaurant_id || u.restaurantId || '';
      }
      return rid;
    } catch (e) { return ''; }
  }

  function _rsKey() {
    // settings.js stores under  tf_restaurant_settings_<rid>
    var rid = _getRid();
    return rid ? 'tf_restaurant_settings_' + rid : 'tf_restaurant_settings';
  }

  function _stateKey() {
    // Isolate table runtime state per restaurant as well
    var rid = _getRid();
    return rid ? 'tf_tables_state_' + rid : 'tf_tables_state';
  }

  // ── Internal state ─────────────────────────────────────────
  let _tables        = {};     // { floorName: [tableObj, …] }
  let _refreshTimer  = null;
  let _listeners     = [];
  let _useMock       = true;   // auto-set to false once real API responds OK
  let _backendChecked = false; // prevent repeated probe on every load()
  // Bug 1/3 Fix: persist in-memory status overrides so that mock reload
  // (every 15s) does NOT overwrite a table that was just cleared to 'available'.
  let _statusOverrides = {};  // { tableId: { status, amount, startedAt, waiter, covers } }

  // ── Helpers ────────────────────────────────────────────────
  function _emit(event, data) {
    _listeners.forEach(fn => { try { fn(event, data); } catch(e){} });
    // Also push to EventBus if available
    if (global.EventBus && EventBus.emit) EventBus.emit(event, data);
  }

  function _elapsed(startedAt) {
    if (!startedAt) return null;
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2,'0')}s` : `${s}s`;
  }

  function _elapsedMins(startedAt) {
    if (!startedAt) return 0;
    return Math.floor((Date.now() - startedAt) / 60000);
  }

  // ── Dynamic config loader ──────────────────────────────────
  //
  // Sole source of truth: tf_restaurant_settings.tables
  // Written by the Settings → Tables UI.
  //
  // If the key is absent or empty, _loadDynamicConfig() writes safe
  // DEFAULT_TABLES into tf_restaurant_settings and returns those, so
  // the system is always self-bootstrapping. No migration layer needed.
  //
  // IDs and labels are taken verbatim from settings — never regenerated —
  // so existing TableSessionManager sessions survive intact.
  function _loadDynamicConfig() {
    try {
      const raw      = localStorage.getItem(_rsKey());
      const settings = raw ? JSON.parse(raw) : {};

      // ── Bootstrap: no tables configured yet → write safe defaults ───────
      // Only bootstrap if admin has NEVER saved a table config before.
      // If tables_initialized is true (admin explicitly saved settings, even
      // with 0 tables), we must NOT overwrite with defaults — that would undo
      // intentional deletions.
      if (!Array.isArray(settings.tables) || 
          (settings.tables.length === 0 && !settings.tables_initialized)) {
        const now = new Date().toISOString();
        settings.tables = DEFAULT_TABLES.map(function (t) {
          return Object.assign({}, t, { createdAt: now, updatedAt: now });
        });
        try {
          localStorage.setItem(_rsKey(), JSON.stringify(settings));
          console.log('[DEFAULT TABLES CREATED] No table config found — wrote ' +
            settings.tables.length + ' default tables to tf_restaurant_settings');
        } catch (e) {
          console.warn('[TableManager] Could not save default tables to localStorage:', e);
        }
      }

      // ── Collect valid table IDs from settings (Step 1) ─────────────────────
      const validTableIds = new Set(
        settings.tables
          .filter(function (t) { return t && t.id && t.active !== false; })
          .map(function (t) { return t.id; })
      );
      console.log('[DYNAMIC TABLE CLEANUP] Valid table IDs from settings: ' +
        Array.from(validTableIds).join(', '));

      // ── Clean stale entries from tf_tables_state (Step 1) ──────────────────
      // Prevents old table IDs (T5/T6/T7/T8 etc.) from being restored via
      // TableManager.restore() and showing up in the rendered table view.
      try {
        const rawState = localStorage.getItem(_stateKey());
        if (rawState) {
          const cachedState = JSON.parse(rawState);
          let staleFound = false;
          Object.keys(cachedState).forEach(function (floor) {
            const arr = cachedState[floor];
            if (!Array.isArray(arr)) return;
            arr.forEach(function (t) {
              if (t && t.id && !validTableIds.has(t.id)) {
                console.log('[STALE TABLE REMOVED] ' + t.id +
                  ' (floor: ' + floor + ') — not in current settings');
                staleFound = true;
              }
            });
            // Keep only valid tables in this floor
            cachedState[floor] = arr.filter(function (t) {
              return t && t.id && validTableIds.has(t.id);
            });
            // Remove floor entirely if it now has no tables
            if (cachedState[floor].length === 0) delete cachedState[floor];
          });
          if (staleFound) {
            localStorage.setItem(_stateKey(), JSON.stringify(cachedState));
            console.log('[RUNTIME STATE SYNCED] tf_tables_state cleaned — stale tables removed');
          }
        }
      } catch (cleanErr) {
        console.warn('[TableManager] Could not clean tf_tables_state:', cleanErr);
      }

      // ── Clean stale _statusOverrides (Step 2) ───────────────────────────────
      // If a table was deleted from settings, its in-memory override must go too
      // so it never gets re-applied during a load() cycle.
      Object.keys(_statusOverrides).forEach(function (id) {
        if (!validTableIds.has(id)) {
          delete _statusOverrides[id];
          console.log('[STALE TABLE REMOVED] Override purged for removed table: ' + id);
        }
      });

      // ── Group by floor, preserving insertion order ───────────────────────
      // RENDER SOURCE = SETTINGS (Step 3) — ONLY tables from tf_restaurant_settings
      // are included. No stale memory, no old floors, no cached mock tables.
      console.log('[RENDER SOURCE = SETTINGS] Building table layout from tf_restaurant_settings.tables only');
      const byFloor = {};
      settings.tables.forEach(function (t) {
        if (!t || !t.id) return;         // skip malformed entries
        if (t.active === false) return;  // skip disabled tables
        const floor = t.floor || 'Ground Floor';
        if (!byFloor[floor]) byFloor[floor] = [];
        byFloor[floor].push({
          id    : t.id,
          label : t.name || t.id,
          status: 'available',           // runtime status always starts fresh
          floor : floor,
        });
      });

      const floorNames  = Object.keys(byFloor);
      const activeCount = settings.tables.filter(function (t) { return t.active !== false; }).length;

      // ── Step 5: Hard reset safety — detect mismatch and log ────────────────
      try {
        const rawState = localStorage.getItem(_stateKey());
        if (rawState) {
          const cachedState   = JSON.parse(rawState);
          const cachedIds     = new Set();
          Object.values(cachedState).forEach(function (arr) {
            if (Array.isArray(arr)) arr.forEach(function (t) { if (t && t.id) cachedIds.add(t.id); });
          });
          const mismatch = Array.from(cachedIds).filter(function (id) { return !validTableIds.has(id); });
          if (mismatch.length > 0) {
            // Should not happen at this point (already cleaned above), but act as a
            // final safety net: nuke tf_tables_state entirely and let it rebuild.
            console.warn('[TableManager] MISMATCH detected — stale IDs still found after cleanup: ' +
              mismatch.join(', ') + '. Performing hard reset of runtime state.');
            localStorage.removeItem('tf_tables_state');
            console.log('[RUNTIME STATE SYNCED] tf_tables_state hard-reset — will rebuild from settings');
          }
        }
      } catch (_) {}

      console.log('[DYNAMIC TABLE SYSTEM ACTIVE]');
      console.log('[SETTINGS TABLES LOADED] ' + activeCount + ' active tables across ' +
        floorNames.length + ' floor(s): ' + floorNames.join(', '));

      return floorNames.length > 0 ? byFloor : null;

    } catch (err) {
      console.warn('[TableManager] _loadDynamicConfig failed — writing safe defaults:', err);
      // Last-resort: return in-memory defaults without touching storage
      const byFloor = {};
      DEFAULT_TABLES.forEach(function (t) {
        const floor = t.floor || 'Ground Floor';
        if (!byFloor[floor]) byFloor[floor] = [];
        byFloor[floor].push({ id: t.id, label: t.name || t.id, status: 'available', floor: floor });
      });
      console.log('[DEFAULT TABLES CREATED] In-memory fallback — ' + DEFAULT_TABLES.length + ' tables');
      return byFloor;
    }
  }

  // ── Core API ───────────────────────────────────────────────
  const TableManager = {

    STATUS,

    /** Subscribe to state events: 'tables:loaded' | 'tables:refreshed' */
    on(fn) { _listeners.push(fn); },
    off(fn) { _listeners = _listeners.filter(f => f !== fn); },

    /** Load tables (auto-detects backend; falls back to mock) */
    async load() {
      // ── First call: probe real backend ────────────────────────
      if (!_backendChecked) {
        _backendChecked = true;
        try {
          const token  = localStorage.getItem('tf_token') || '';
          const origin = (typeof tfApiBase === 'function') ? tfApiBase()
            : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
                ? 'http://localhost:3000' : window.location.origin);
          const probe = await fetch(origin + API_ENDPOINT, {
            headers: { 'Authorization': `Bearer ${token}` }
          });
          if (probe.ok) {
            _useMock = false;
            console.log('[TableManager] Real /api/tables backend detected ✅');
          } else {
            console.info('[TableManager] /api/tables returned', probe.status, '— using mock data');
          }
        } catch (_) {
          console.info('[TableManager] Backend unreachable — using mock data');
        }
      }

      if (_useMock) {
        // ── Dynamic table config — sole source of truth ──────────────────────
        // _loadDynamicConfig() reads tf_restaurant_settings.tables (managed by
        // the Settings → Tables UI). If the key is absent it self-bootstraps
        // DEFAULT_TABLES so the system never needs a migration layer.
        const dynamicConfig = _loadDynamicConfig();
        _tables = JSON.parse(JSON.stringify(dynamicConfig || {}));
        // Bug 1/3 Fix: re-apply in-memory overrides so cleared/updated tables
        // don't snap back to stale values on every 15 s auto-refresh.
        // NOTE: _statusOverrides was already pruned inside _loadDynamicConfig()
        // so only valid (settings-backed) overrides survive to this point.
        Object.entries(_statusOverrides).forEach(([id, override]) => {
          Object.values(_tables).forEach(arr => {
            const t = arr.find(x => x.id === id);
            if (t) Object.assign(t, override);
          });
        });

        // Step 2: Strict render source verification — log final live IDs
        const _liveIds = new Set();
        Object.values(_tables).forEach(function (arr) {
          arr.forEach(function (t) { if (t && t.id) _liveIds.add(t.id); });
        });
        console.log('[RENDER SOURCE = SETTINGS] In-memory table IDs after load: ' +
          Array.from(_liveIds).join(', '));

        _emit('tables:loaded', { tables: _tables });
        return _tables;
      }

      // ── Real backend path ──────────────────────────────────────
      try {
        const token  = localStorage.getItem('tf_token') || '';
        const origin = (typeof tfApiBase === 'function') ? tfApiBase()
          : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
              ? 'http://localhost:3000' : window.location.origin);
        const res = await fetch(origin + API_ENDPOINT, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        _tables = await res.json();
        _emit('tables:loaded', { tables: _tables });
        return _tables;
      } catch (err) {
        console.error('[TableManager] API load failed, using dynamic config:', err.message);
        _useMock = true;
        _backendChecked = false; // allow re-probe next time
        const dynamicFallback = _loadDynamicConfig();
        _tables = JSON.parse(JSON.stringify(dynamicFallback || {}));
        _emit('tables:loaded', { tables: _tables });
        return _tables;
      }
    },

    /** Get current tables (flat array or by floor), overlaying live session data */
    getTables(floor) {
      if (floor) return (_tables[floor] || []).map(t => this._enrich(t));
      const all = [];
      Object.values(_tables).forEach(arr => arr.forEach(t => all.push(this._enrich(t))));
      return all;
    },

    getFloors() { return Object.keys(_tables); },

    /**
     * Enrich a table with live-computed fields.
     * Phase 7C: overlays real TableSessionManager data when available so
     * table cards always reflect the live cart — even when using mock data.
     *
     * O4 FIX: If the in-memory record was explicitly set to 'available'
     * by setStatus() (i.e. after Clear Table), honour that and skip the
     * session overlay entirely. This prevents _enrich() from reading a
     * stale mock status back out of _tables[] after the session was removed
     * from localStorage but before the next full load() call.
     */
    _enrich(t) {
      // ── Phase 34 FIX: Session takes priority over in-memory/override status ──
      // Always check the live session FIRST. A session with an active status
      // (running, kot_sent, printed, paid, on_hold) must always win — even when
      // the API reload or a setStatus() override has marked the table 'available'
      // in memory. This prevents payment settlement from flipping a PAID table
      // back to AVAILABLE on the next 15-second auto-refresh cycle.

      // Pull live session from TableSessionManager if loaded
      let session = null;
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        session = global.TableSessionManager.get(t.id);
      }

      // FIX: Ignore ghost sessions whose status is 'available' — left behind when a
      // user opened the counter without adding any items.
      if (session && session.status === 'available') {
        session = null;
      }

      // If a live active session exists, ALWAYS return its status — ignore the
      // in-memory/override status entirely. This is the Phase 34 core fix:
      // a PAID session must show PAID, even if the backend reload returned 'available'.
      if (session && session.status !== 'available') {
        return {
          ...t,
          status:      session.status,
          // Phase 7E.6 FIX: prefer finalTotal (discount-aware) over amount (pre-order-discount)
          amount:      session.finalTotal || session.amount || 0,
          startedAt:   session.startedAt,
          elapsed:     _elapsed(session.startedAt),
          elapsedMins: _elapsedMins(session.startedAt),
          waiter:      session.waiter || t.waiter || '',
          covers:      session.covers || t.covers || 0,
          cartCount:   (session.cart || []).length,   // FIX 2: carry through for buildTableCard
          _liveSession: true,
        };
      }

      // ── Phase 53.1 FIX: NO LOCAL SESSION — authority depends on data source ──────
      //
      // MOCK MODE  (_useMock === true):
      //   No session means no local activity → table is available.
      //   Session state IS the sole source of truth in mock mode.
      //
      // REAL BACKEND MODE (_useMock === false):
      //   The server derives occupancy from MongoDB orders (GET /api/tables).
      //   The absence of a LOCAL session on this device is irrelevant — the order
      //   may have been placed from a different device.
      //   MongoDB-derived server status is the authority; preserve it as-is.
      //   Only fall back to 'available' when the server itself said 'available'.
      //
      // Exception: 'reserved' tables intentionally have no session in either mode.

      if (!_useMock) {
        // Real-backend path: trust the server-returned status unconditionally.
        // Local session absence must NOT override an occupied server status.
        return {
          ...t,
          // t.status already reflects what GET /api/tables returned from MongoDB.
          elapsed:     t.startedAt ? _elapsed(t.startedAt) : null,
          elapsedMins: t.startedAt ? _elapsedMins(t.startedAt) : 0,
          cartCount:   0,   // no local session → no local cart count
        };
      }

      // Mock-mode fallback below (local-session authority preserved for single-device):

      if (t.status === STATUS.RESERVED) {
        return {
          ...t,
          elapsed:     null,
          elapsedMins: 0,
          cartCount:   0,
        };
      }

      // Mock mode + no session → AVAILABLE
      return {
        ...t,
        status:      STATUS.AVAILABLE,
        amount:      0,
        startedAt:   null,
        elapsed:     null,
        elapsedMins: 0,
        cartCount:   0,
      };
    },

    /** Update a single table's status locally (optimistic) */
    setStatus(tableId, status, extra = {}) {
      // Bug 1/3 Fix: record the override so it survives mock reloads.
      _statusOverrides[tableId] = { status, ...extra };
      Object.values(_tables).forEach(arr => {
        const t = arr.find(x => x.id === tableId);
        if (t) Object.assign(t, { status, ...extra });
      });
      _emit('tables:updated', { tableId, status });
    },

    /**
     * Open the counter for a table.
     * Phase 7C: opens (or resumes) a TableSession, then navigates to
     * counter.html?table=T5
     * counter.js always checks TableSessionManager on load and restores automatically.
     */
    openTable(tableId) {
      const all = this.getTables();
      const tbl = all.find(t => t.id === tableId);
      if (!tbl) return;

      // Do NOT open/create a session here — that would flip the table to
      // RUNNING before any items are added. counter.js creates the session
      // lazily via saveCart() → open() only when the first item is added.

      // counter.js will auto-restore from TableSessionManager on load — no ?restore flag needed
      const url = `../counter/counter.html?table=${encodeURIComponent(tableId)}`;
      window.location.href = url;
    },

    /**
     * Phase 7E.3.1 — Transfer a table's session to an available table.
     * Delegates to TableSessionManager.transfer(), then updates in-memory
     * state for both tables so the UI reflects the change immediately
     * without waiting for the next load() cycle.
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Object} [opts]  { by: staffName }
     * @returns {{ ok:boolean, session?:Object, error?:string }}
     */
    transferTable(sourceTableId, targetTableId, opts) {
      // ── Delegate session migration to TableSessionManager ──────────────────
      if (!global.TableSessionManager || typeof global.TableSessionManager.transfer !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.transfer(sourceTableId, targetTableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // ── Update in-memory TableManager state immediately ───────────────────
      // Source → available
      this.setStatus(sourceTableId, STATUS.AVAILABLE, {
        amount: 0, startedAt: null, waiter: '', covers: 0,
      });

      // Target → inherit session state
      this.setStatus(targetTableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:transferred', {
        fromTableId : sourceTableId,
        toTableId   : targetTableId,
        sessionId   : session.sessionId,
      });

      return result;
    },

    /**
     * Phase 7E.3.2 — Merge one or more table sessions into a primary table.
     * Delegates to TableSessionManager.merge(), then updates in-memory state
     * for all affected tables so the UI reflects the change immediately.
     *
     * @param {string}   primaryTableId
     * @param {string[]} secondaryTableIds
     * @param {Object}   [opts]  { by: staffName }
     * @returns {{ ok:boolean, session?:Object, mergedIds?:string[], error?:string }}
     */
    mergeTable(primaryTableId, secondaryTableIds, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.merge !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.merge(primaryTableId, secondaryTableIds, opts);
      if (!result.ok) return result;

      const session = result.session;

      // ── Update in-memory state for all affected tables ─────────────────────
      // Secondaries → available
      (result.mergedIds || secondaryTableIds).forEach(secId => {
        this.setStatus(secId, STATUS.AVAILABLE, {
          amount: 0, startedAt: null, waiter: '', covers: 0,
        });
      });

      // Primary → enriched merged state
      this.setStatus(primaryTableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : session.covers || (session.meta && session.meta.covers) || 0,
      });

      _emit('tables:merged', {
        primaryTableId,
        mergedTableIds : result.mergedIds || secondaryTableIds,
        sessionId      : session.sessionId,
        amount         : session.amount,
      });

      return result;
    },

    /**
     * Phase 7E.3.3.3 — Split a table session to an available target table.
     * Delegates to TableSessionManager.split(), then updates in-memory state
     * for both tables so the UI reflects the change immediately.
     *
     * @param {string} sourceTableId
     * @param {string} targetTableId
     * @param {Array}  splitItems   — [{ key, qty }, …]
     * @param {Object} [opts]       — { by: staffName }
     * @returns {{ ok:boolean, sourceSession?:Object, targetSession?:Object, error?:string }}
     */
    splitTable(sourceTableId, targetTableId, splitItems, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.split !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.split(sourceTableId, targetTableId, splitItems, opts);
      if (!result.ok) return result;

      const { sourceSession, targetSession } = result;

      // ── Update in-memory state for source (reduced cart) ──────────────────
      this.setStatus(sourceTableId, sourceSession.status, {
        amount    : sourceSession.amount    || 0,
        startedAt : sourceSession.startedAt || null,
        waiter    : (sourceSession.meta && sourceSession.meta.waiter && sourceSession.meta.waiter.name)
                    || sourceSession.waiter || '',
        covers    : (sourceSession.meta && sourceSession.meta.covers) || sourceSession.covers || 0,
      });

      // ── Update in-memory state for target (new running session) ───────────
      this.setStatus(targetTableId, STATUS.RUNNING, {
        amount    : targetSession.amount    || 0,
        startedAt : targetSession.startedAt || null,
        waiter    : targetSession.waiter || '',
        covers    : 0,
      });

      _emit('tables:split', {
        sourceTableId,
        targetTableId,
        splitItems,
        sourceAmount : sourceSession.amount,
        targetAmount : targetSession.amount,
      });

      return result;
    },

    /**
     * Phase 7E.4 — Place a table's order on hold.
     * Delegates to TableSessionManager.holdOrder(), then updates in-memory
     * state so the UI reflects ON_HOLD immediately without a load() cycle.
     *
     * @param {string} tableId
     * @param {Object} [opts]  { reason: string, by: string }
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    holdTable(tableId, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.holdOrder !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.holdOrder(tableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // Optimistic in-memory update
      this.setStatus(tableId, STATUS.ON_HOLD, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:held', {
        tableId   : tableId,
        sessionId : session.sessionId,
        reason    : (opts && opts.reason) || '',
      });

      return result;
    },

    /**
     * Phase 7E.4 — Resume a held order.
     * Delegates to TableSessionManager.resumeOrder(), then updates in-memory
     * state so the UI reflects the restored status immediately.
     *
     * @param {string} tableId
     * @param {Object} [opts]  { by: string }
     * @returns {{ ok: boolean, session?: Object, error?: string }}
     */
    resumeTable(tableId, opts) {
      if (!global.TableSessionManager || typeof global.TableSessionManager.resumeOrder !== 'function') {
        return { ok: false, error: 'TableSessionManager not available.' };
      }

      const result = global.TableSessionManager.resumeOrder(tableId, opts);
      if (!result.ok) return result;

      const session = result.session;

      // Optimistic in-memory update — restore to the pre-hold status
      this.setStatus(tableId, session.status, {
        amount    : session.amount    || 0,
        startedAt : session.startedAt || null,
        waiter    : (session.meta && session.meta.waiter && session.meta.waiter.name)
                    || session.waiter || '',
        covers    : (session.meta && session.meta.covers) || session.covers || 0,
      });

      _emit('tables:resumed', {
        tableId     : tableId,
        sessionId   : session.sessionId,
        restoredTo  : session.status,
        resumeCount : session.resumeCount,
      });

      return result;
    },

    /** Start auto-refresh */
    startRefresh(callback) {
      this.stopRefresh();
      _refreshTimer = setInterval(async () => {
        await this.load();
        _emit('tables:refreshed', { tables: _tables });
        if (callback) callback(_tables);
      }, REFRESH_INTERVAL_MS);
    },

    stopRefresh() {
      if (_refreshTimer) { clearInterval(_refreshTimer); _refreshTimer = null; }
    },

    /** Persist state to localStorage (for crash recovery) */
    persist() {
      try { localStorage.setItem(_stateKey(), JSON.stringify(_tables)); } catch(e){}
    },

    restore() {
      try {
        const raw = localStorage.getItem(_stateKey());
        if (!raw) return;
        const cached = JSON.parse(raw);

        // ── Step 1/5: Strip stale IDs before restoring ─────────────────────────
        // Prevents deleted tables (T5/T6/T7/T8 etc.) from being resurrected via
        // a crash-recovery restore. Build valid ID set from current settings.
        let validIds = null;
        try {
          const sRaw = localStorage.getItem(_rsKey());
          if (sRaw) {
            const sObj = JSON.parse(sRaw);
            if (Array.isArray(sObj.tables) && sObj.tables.length > 0) {
              validIds = new Set(
                sObj.tables
                  .filter(function (t) { return t && t.id && t.active !== false; })
                  .map(function (t) { return t.id; })
              );
            }
          }
        } catch (_) {}

        if (validIds) {
          Object.keys(cached).forEach(function (floor) {
            const arr = cached[floor];
            if (!Array.isArray(arr)) { delete cached[floor]; return; }
            cached[floor] = arr.filter(function (t) {
              if (!t || !t.id) return false;
              if (!validIds.has(t.id)) {
                console.log('[STALE TABLE REMOVED] restore() skipping ' + t.id +
                  ' — not in current settings');
                return false;
              }
              return true;
            });
            if (cached[floor].length === 0) delete cached[floor];
          });
          console.log('[RUNTIME STATE SYNCED] restore() applied with stale-table filter');
        }

        _tables = cached;
      } catch(e){}
    },

    /** Stats helpers */
    stats() {
      const all = this.getTables();
      return {
        total:     all.length,
        available: all.filter(t => t.status === STATUS.AVAILABLE).length,
        running:   all.filter(t => t.status === STATUS.RUNNING).length,
        kot_sent:  all.filter(t => t.status === STATUS.KOT_SENT).length,
        printed:   all.filter(t => t.status === STATUS.PRINTED).length,
        paid:      all.filter(t => t.status === STATUS.PAID).length,
        pending:   all.filter(t => t.status === STATUS.PENDING).length,
        reserved:  all.filter(t => t.status === STATUS.RESERVED).length,
        on_hold:   all.filter(t => t.status === STATUS.ON_HOLD).length,   // Phase 7E.4
        revenue:   all.reduce((s, t) => s + (t.amount || 0), 0),
      };
    },
  };

  // ── Export ─────────────────────────────────────────────────
  global.TableManager = TableManager;

})(window);

/* ── waiter-manager.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/waiter-manager.js — NextGenAutomations POS
//  Phase 7F.3.5 — Waiter Assignment System
//
//  WHAT THIS FILE IS:
//    Centralized runtime waiter assignment engine.
//    Handles assigning, reassigning, and tracking waiters for tables and orders.
//    Reads all waiter data from StaffManager (never hardcoded names).
//
//  WHAT THIS FILE IS NOT:
//    ✗ Not an authentication layer
//    ✗ Not attendance / payroll / commission tracking
//    ✗ Does not rewrite the table session engine
//    Assignment ≠ Authentication. Real access control is in PermissionEngine.
//
//  LOAD ORDER:
//    1. staff-manager.js         (StaffManager.getAll, getActiveWaiters)
//    2. role-registry.js         (RoleRegistry.renderBadgeCompact)
//    3. current-staff.js         (CurrentStaff.get — for auto-assign)
//    4. table-session-manager.js (TableSessionManager.update)
//    5. waiter-manager.js        ← this file
//
//  ASSIGNMENT MODEL (stored in session.meta.waiter):
//    {
//      waiterId    : "staff_004",        — StaffManager id
//      waiterName  : "Rahul",            — display name (cached from StaffManager)
//      assignedAt  : 1716900000000,      — epoch ms
//      assignedBy  : "staff_001",        — operator who made the assignment
//      previousWaiter : {                — last waiter before reassignment (or null)
//        waiterId   : "staff_003",
//        waiterName : "Priya",
//        assignedAt : 1716890000000,
//      },
//      reassignedBy : "staff_001",       — set only on reassignment
//      reassignedAt : 1716900500000,     — set only on reassignment
//    }
//
//  FALLBACK:
//    If a waiter is deleted / deactivated, lookups return { waiterId, waiterName: 'Unassigned' }.
//
//  PUBLIC API:
//    WaiterManager.getWaiters()                       → active waiter staff[]
//    WaiterManager.assign(tableId, waiterId, opts)    → assignment object | null
//    WaiterManager.autoAssign(tableId)                → assignment object | null
//    WaiterManager.reassign(tableId, newWaiterId, opts) → assignment object | null
//    WaiterManager.getAssignment(tableId)             → assignment object | null
//    WaiterManager.getWaiterName(tableId)             → string (or 'Unassigned')
//    WaiterManager.clearAssignment(tableId)           → void
//    WaiterManager.resolveWaiter(waiterId)            → {waiterId, waiterName} | null
//    WaiterManager.buildDropdownHTML(opts)            → HTML string for <select> options
//    WaiterManager.renderChip(tableId)                → HTML string for waiter chip
//    WaiterManager.attachDropdown(selectEl, opts)     → void (populates a <select>)
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ─── Internal: resolve waiter role criteria ───────────────────────────────
  // Roles that can be assigned as a waiter on a table.
  // Mirrors StaffManager.getActiveWaiters() logic — waiter + captain.
  var WAITER_ROLES = ['waiter', 'captain'];

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function _now() { return Date.now(); }

  /** Current operator id, or empty string if unavailable. */
  function _operatorId() {
    try {
      if (typeof CurrentStaff !== 'undefined' && CurrentStaff.getId) {
        return CurrentStaff.getId() || '';
      }
    } catch (e) {}
    return '';
  }

  /** Emit via eventBus (both lowercase and uppercase variants). */
  function _emit(event, payload) {
    if (global.eventBus && typeof global.eventBus.emit === 'function') {
      global.eventBus.emit(event, payload);
    }
    if (global.EventBus && typeof global.EventBus.emit === 'function') {
      global.EventBus.emit(event, payload);
    }
  }

  // ─── localStorage persistence key ───────────────────────────────────────
  // Stored OUTSIDE TableSessionManager so waiter assignments survive
  // session close/clear on navigation (counter page closing session on back).
  var _LS_KEY = 'tf_waiter_assignments';

  /** Load the entire assignments map from localStorage. */
  function _loadLS() {
    try {
      var raw = localStorage.getItem(_LS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  /** Persist the entire assignments map to localStorage. */
  function _saveLS(map) {
    try { localStorage.setItem(_LS_KEY, JSON.stringify(map)); } catch (e) {}
  }

  /**
   * Read assignment for a tableId.
   * Priority: TableSessionManager (live session) → localStorage (persisted fallback).
   * If found only in localStorage, re-syncs back into session so it stays warm.
   */
  function _readAssignment(tableId) {
    // 1. Try live session first
    try {
      if (typeof TableSessionManager !== 'undefined') {
        var session = TableSessionManager.get(tableId);
        if (session && session.meta && session.meta.waiter && session.meta.waiter.waiterId) {
          // Warm the localStorage copy too (keep them in sync)
          var map = _loadLS();
          map[tableId] = session.meta.waiter;
          _saveLS(map);
          return session.meta.waiter;
        }
      }
    } catch (e) {}

    // 2. Fallback: localStorage (survives session close / page navigation)
    try {
      var lsMap = _loadLS();
      var lsAssignment = lsMap[tableId];
      if (lsAssignment && lsAssignment.waiterId) {
        console.log('[WaiterManager] Restored assignment for table', tableId,
          'from localStorage → waiter:', lsAssignment.waiterName);
        // Re-sync back into session if session exists
        try {
          if (typeof TableSessionManager !== 'undefined') {
            var sess = TableSessionManager.get(tableId);
            if (sess) {
              TableSessionManager.update(tableId, {
                meta  : { waiter: lsAssignment },
                waiter: lsAssignment.waiterName || '',
              });
            }
          }
        } catch (e2) {}
        return lsAssignment;
      }
    } catch (e) {}

    return null;
  }

  /**
   * Write assignment to BOTH TableSessionManager (live) AND localStorage (persisted).
   * Dual-write ensures the assignment survives page navigation / session close.
   */
  function _writeAssignment(tableId, assignment) {
    // 1. Persist to localStorage FIRST (always succeeds regardless of session state)
    try {
      var map = _loadLS();
      if (assignment) {
        map[tableId] = assignment;
      } else {
        delete map[tableId]; // clearAssignment passes null
      }
      _saveLS(map);
      console.log('[WaiterManager] Assignment saved to localStorage for table:', tableId,
        assignment ? ('→ ' + assignment.waiterName) : '→ cleared');
    } catch (e) {
      console.warn('[WaiterManager] localStorage write failed:', e);
    }

    // 2. Also write into live TableSessionManager session
    try {
      if (typeof TableSessionManager !== 'undefined') {
        TableSessionManager.update(tableId, {
          meta  : { waiter: assignment },
          waiter: assignment ? assignment.waiterName : '',
        });
      }
    } catch (e) {
      console.warn('[WaiterManager] Could not write assignment to session:', e);
    }
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  var WaiterManager = {

    // ── getWaiters ────────────────────────────────────────────────────────────
    /**
     * Returns all active staff eligible to be assigned as waiter.
     * Uses StaffManager.getActiveWaiters() which includes waiter + captain roles.
     *
     * @returns {Array<{id, name, role, active}>}
     */
    getWaiters: function () {
      if (typeof StaffManager !== 'undefined') {
        // getActiveWaiters returns waiter + captain — correct set
        var waiters = StaffManager.getActiveWaiters();
        if (waiters && waiters.length > 0) return waiters;
        // Fallback: filter all active staff by WAITER_ROLES manually
        return StaffManager.getAll().filter(function (s) {
          return s.active && WAITER_ROLES.indexOf(s.role) !== -1;
        });
      }
      console.warn('[WaiterManager] StaffManager not available — returning empty waiter list.');
      return [];
    },

    // ── resolveWaiter ─────────────────────────────────────────────────────────
    /**
     * Lookup a waiter by id from StaffManager.
     * If the waiter is deleted or inactive, returns { waiterId, waiterName:'Unassigned' }.
     *
     * @param {string} waiterId
     * @returns {{ waiterId: string, waiterName: string } | null}
     */
    resolveWaiter: function (waiterId) {
      if (!waiterId) return null;
      if (typeof StaffManager !== 'undefined') {
        var staff = StaffManager.getById(waiterId);
        if (staff) {
          return {
            waiterId  : staff.id,
            waiterName: staff.active ? staff.name : 'Unassigned',
          };
        }
      }
      // Id not found in StaffManager — deleted/inactive
      return { waiterId: waiterId, waiterName: 'Unassigned' };
    },

    // ── assign ────────────────────────────────────────────────────────────────
    /**
     * Assign a waiter to a table session.
     * Creates a fresh assignment; replaces any existing one.
     * For mid-session changes use reassign() which keeps history.
     *
     * @param {string} tableId
     * @param {string} waiterId   — StaffManager id
     * @param {Object} [opts]
     * @param {string} [opts.assignedBy]  — operator id (defaults to CurrentStaff)
     * @returns {Object|null}  assignment model, or null on failure
     */
    assign: function (tableId, waiterId, opts) {
      opts = opts || {};
      var resolved = WaiterManager.resolveWaiter(waiterId);
      if (!resolved) {
        console.warn('[WaiterManager] assign() — unknown waiterId:', waiterId);
        return null;
      }

      var assignment = {
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        assignedAt     : _now(),
        assignedBy     : opts.assignedBy || _operatorId(),
        previousWaiter : null,
        reassignedBy   : null,
        reassignedAt   : null,
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER ASSIGNED] table:', tableId,
        '| waiter:', resolved.waiterName, '(' + resolved.waiterId + ')',
        '| by:', assignment.assignedBy);

      _emit('WAITER_ASSIGNED', {
        tableId     : tableId,
        waiterId    : resolved.waiterId,
        waiterName  : resolved.waiterName,
        assignedBy  : assignment.assignedBy,
        assignedAt  : assignment.assignedAt,
      });

      return assignment;
    },

    // ── autoAssign ────────────────────────────────────────────────────────────
    /**
     * Auto-assign the currently logged-in staff member as waiter,
     * IF they have a waiter-eligible role.
     *
     * Designed to be called when a table is opened.
     * No-ops silently if operator is not a waiter or table already has a waiter.
     *
     * @param {string} tableId
     * @returns {Object|null}  assignment model or null if skipped
     */
    autoAssign: function (tableId) {
      // Skip if table already has a waiter
      var existing = _readAssignment(tableId);
      if (existing && existing.waiterId) {
        return null; // already assigned, don't overwrite
      }

      var op = null;
      try {
        if (typeof CurrentStaff !== 'undefined') op = CurrentStaff.get();
      } catch (e) {}

      if (!op || !op.id) return null;
      if (WAITER_ROLES.indexOf(op.role) === -1) return null; // not a waiter role

      var assignment = {
        waiterId       : op.id,
        waiterName     : op.name || 'Waiter',
        assignedAt     : _now(),
        assignedBy     : op.id,  // self-assigned
        previousWaiter : null,
        reassignedBy   : null,
        reassignedAt   : null,
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER AUTO-ASSIGNED] table:', tableId,
        '| waiter:', assignment.waiterName, '(' + assignment.waiterId + ')');

      _emit('WAITER_ASSIGNED', {
        tableId    : tableId,
        waiterId   : assignment.waiterId,
        waiterName : assignment.waiterName,
        assignedBy : assignment.assignedBy,
        assignedAt : assignment.assignedAt,
        auto       : true,
      });

      return assignment;
    },

    // ── reassign ──────────────────────────────────────────────────────────────
    /**
     * Reassign the waiter for a table mid-session.
     * Preserves the previous waiter in assignment history.
     *
     * @param {string} tableId
     * @param {string} newWaiterId
     * @param {Object} [opts]
     * @param {string} [opts.reassignedBy]  — operator id (defaults to CurrentStaff)
     * @returns {Object|null}
     */
    reassign: function (tableId, newWaiterId, opts) {
      opts = opts || {};
      var resolved = WaiterManager.resolveWaiter(newWaiterId);
      if (!resolved) {
        console.warn('[WaiterManager] reassign() — unknown newWaiterId:', newWaiterId);
        return null;
      }

      var previous = _readAssignment(tableId);
      var previousSnapshot = previous
        ? { waiterId: previous.waiterId, waiterName: previous.waiterName, assignedAt: previous.assignedAt }
        : null;

      var reassignedBy = opts.reassignedBy || _operatorId();

      var assignment = {
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        assignedAt     : previous ? previous.assignedAt : _now(), // preserve original assignment time
        assignedBy     : previous ? previous.assignedBy : reassignedBy,
        previousWaiter : previousSnapshot,
        reassignedBy   : reassignedBy,
        reassignedAt   : _now(),
      };

      _writeAssignment(tableId, assignment);

      console.log('[WAITER REASSIGNED] table:', tableId,
        '| previous:', previousSnapshot ? previousSnapshot.waiterName : 'none',
        '| new:', resolved.waiterName, '(' + resolved.waiterId + ')',
        '| by:', reassignedBy);

      _emit('WAITER_REASSIGNED', {
        tableId        : tableId,
        waiterId       : resolved.waiterId,
        waiterName     : resolved.waiterName,
        previousWaiter : previousSnapshot,
        reassignedBy   : reassignedBy,
        reassignedAt   : assignment.reassignedAt,
      });

      return assignment;
    },

    // ── getAssignment ─────────────────────────────────────────────────────────
    /**
     * Returns the current waiter assignment for a table, or null if unassigned.
     * Always validates the waiter is still active in StaffManager.
     *
     * @param {string} tableId
     * @returns {Object|null}
     */
    getAssignment: function (tableId) {
      var raw = _readAssignment(tableId);
      if (!raw || !raw.waiterId) return null;

      // Validate against StaffManager — if waiter was deleted/deactivated, show Unassigned
      var resolved = WaiterManager.resolveWaiter(raw.waiterId);
      if (!resolved || resolved.waiterName === 'Unassigned') {
        return Object.assign({}, raw, { waiterName: 'Unassigned', _inactive: true });
      }

      return raw;
    },

    // ── getWaiterName ─────────────────────────────────────────────────────────
    /**
     * Convenience: returns waiter display name for a table, or 'Unassigned'.
     *
     * @param {string} tableId
     * @returns {string}
     */
    getWaiterName: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      return (a && a.waiterName) ? a.waiterName : 'Unassigned';
    },

    // ── clearAssignment ───────────────────────────────────────────────────────
    /**
     * Remove the waiter assignment from a table session.
     *
     * @param {string} tableId
     */
    clearAssignment: function (tableId) {
      _writeAssignment(tableId, null);
      console.log('[WaiterManager] Assignment cleared for table:', tableId);
    },

    // ── buildDropdownHTML ─────────────────────────────────────────────────────
    /**
     * Build <option> elements for a waiter <select> dropdown.
     * Includes role badge icons from RoleRegistry.
     *
     * @param {Object} [opts]
     * @param {string} [opts.placeholder]   — e.g. "Select Waiter" (value="")
     * @param {string} [opts.selectedId]    — pre-select this waiterId
     * @param {boolean} [opts.includeUnassigned] — add "Unassigned" option (value="")
     * @returns {string}  HTML fragment of <option> elements
     */
    buildDropdownHTML: function (opts) {
      opts = opts || {};
      var waiters = WaiterManager.getWaiters();
      var html    = '';

      if (opts.placeholder) {
        html += '<option value="">' + _esc(opts.placeholder) + '</option>';
      }
      if (opts.includeUnassigned) {
        html += '<option value="">— Unassigned —</option>';
      }

      for (var i = 0; i < waiters.length; i++) {
        var w       = waiters[i];
        var icon    = '';
        var sel     = (w.id === opts.selectedId) ? ' selected' : '';
        try {
          if (typeof RoleRegistry !== 'undefined') {
            icon = RoleRegistry.getRoleIcon(w.role) + '\u00a0';
          }
        } catch (e) {}
        html += '<option value="' + _esc(w.id) + '"' + sel + '>'
          + icon + _esc(w.name)
          + '</option>';
      }

      return html;
    },

    // ── attachDropdown ────────────────────────────────────────────────────────
    /**
     * Populate an existing <select> element with waiter options.
     * Safe to call multiple times — replaces content each time.
     *
     * @param {HTMLSelectElement} selectEl
     * @param {Object} [opts]  — same as buildDropdownHTML opts
     */
    attachDropdown: function (selectEl, opts) {
      if (!selectEl) return;
      selectEl.innerHTML = WaiterManager.buildDropdownHTML(opts);
    },

    // ── renderChip ────────────────────────────────────────────────────────────
    /**
     * Render a compact waiter chip HTML for display on table cards.
     *
     * Example output:
     *   <span class="waiter-chip waiter-chip--assigned">🍽️ Rahul</span>
     *   <span class="waiter-chip waiter-chip--unassigned">Unassigned</span>
     *
     * @param {string} tableId
     * @returns {string}  HTML string
     */
    renderChip: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      if (!a || !a.waiterId || a.waiterName === 'Unassigned') {
        return '<span class="waiter-chip waiter-chip--unassigned">Unassigned</span>';
      }

      var icon = '🍽️';
      try {
        if (typeof RoleRegistry !== 'undefined') {
          var s = typeof StaffManager !== 'undefined' ? StaffManager.getById(a.waiterId) : null;
          if (s) icon = RoleRegistry.getRoleIcon(s.role);
        }
      } catch (e) {}

      return '<span class="waiter-chip waiter-chip--assigned" title="Waiter: ' + _esc(a.waiterName) + '">'
        + icon + '\u00a0' + _esc(a.waiterName)
        + '</span>';
    },

    // ── getSettlementData ─────────────────────────────────────────────────────
    /**
     * Returns servedBy object for inclusion in settlement / order history payloads.
     *
     * @param {string} tableId
     * @returns {{ servedBy: string, servedByName: string }}
     */
    getSettlementData: function (tableId) {
      var a = WaiterManager.getAssignment(tableId);
      return {
        servedBy    : a ? a.waiterId   : '',
        servedByName: a ? a.waiterName : 'Unassigned',
      };
    },

    // ── openAssignModal ───────────────────────────────────────────────────────
    /**
     * Opens the built-in waiter assignment modal for a table.
     * Injects the modal DOM if not already present, then shows it.
     *
     * @param {string} tableId
     * @param {Object} [opts]
     * @param {Function} [opts.onAssigned]  — callback(assignment) after assign/reassign
     */
    openAssignModal: function (tableId, opts) {
      opts = opts || {};
      _ensureModalCSS();

      var existing = _readAssignment(tableId);
      var currentId   = existing ? existing.waiterId   : '';
      var currentName = existing ? existing.waiterName : '';
      var isReassign  = !!(existing && existing.waiterId);

      var waiters = WaiterManager.getWaiters();
      var tableLabel = tableId; // could be enriched from TableManager if needed

      // Build options
      var optionsHtml = '<option value="">— Select Waiter —</option>';
      for (var i = 0; i < waiters.length; i++) {
        var w    = waiters[i];
        var icon = '';
        var sel  = (w.id === currentId) ? ' selected' : '';
        try {
          if (typeof RoleRegistry !== 'undefined') icon = RoleRegistry.getRoleIcon(w.role) + '\u00a0';
        } catch(e) {}
        var badgeHtml = '';
        try {
          if (typeof RoleRegistry !== 'undefined') badgeHtml = RoleRegistry.renderBadgeCompact(w.role);
        } catch(e) {}
        optionsHtml += '<option value="' + _esc(w.id) + '"' + sel + '>'
          + icon + _esc(w.name) + '</option>';
      }

      // Build waiter list for visual selection
      var listHtml = '';
      if (waiters.length === 0) {
        listHtml = '<div class="wm-no-waiters">No active waiters configured.<br>'
          + '<small>Add waiters in Settings → Staff Management.</small></div>';
      } else {
        for (var j = 0; j < waiters.length; j++) {
          var ww = waiters[j];
          var isSelected = (ww.id === currentId);
          var roleIcon   = '🍽️';
          var roleColor  = '#fbbf24';
          var roleBadge  = '';
          try {
            if (typeof RoleRegistry !== 'undefined') {
              roleIcon  = RoleRegistry.getRoleIcon(ww.role);
              roleColor = RoleRegistry.getRoleColor(ww.role);
              roleBadge = RoleRegistry.renderBadgeCompact(ww.role);
            }
          } catch(e) {}
          listHtml += '<div class="wm-waiter-item' + (isSelected ? ' wm-selected' : '') + '"'
            + ' data-id="' + _esc(ww.id) + '"'
            + ' onclick="WaiterManager._modalSelect(\'' + _esc(ww.id) + '\')">'
            + '<span class="wm-waiter-avatar" style="background:' + roleColor + '22;border-color:' + roleColor + '44">'
            + roleIcon
            + '</span>'
            + '<span class="wm-waiter-info">'
            + '<span class="wm-waiter-name">' + _esc(ww.name) + '</span>'
            + '<span class="wm-waiter-badge">' + roleBadge + '</span>'
            + '</span>'
            + (isSelected ? '<span class="wm-check">✓</span>' : '')
            + '</div>';
        }
      }

      var previousHtml = '';
      if (isReassign && existing.previousWaiter && existing.previousWaiter.waiterName) {
        previousHtml = '<div class="wm-previous-info">Previous: '
          + _esc(existing.previousWaiter.waiterName) + '</div>';
      }

      var modalHtml = '<div class="wm-overlay" id="wm-overlay" onclick="WaiterManager._closeModal()">'
        + '<div class="wm-modal" onclick="event.stopPropagation()">'
        + '<div class="wm-header">'
        + '<div class="wm-title">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>'
        + (isReassign ? 'Reassign Waiter' : 'Assign Waiter')
        + '</div>'
        + '<span class="wm-table-tag">Table ' + _esc(tableLabel) + '</span>'
        + '<button class="wm-close" onclick="WaiterManager._closeModal()">✕</button>'
        + '</div>'
        + (currentName ? '<div class="wm-current-info">Current: <strong>' + _esc(currentName) + '</strong></div>' : '')
        + previousHtml
        + '<div class="wm-list" id="wm-list">' + listHtml + '</div>'
        + '<div class="wm-footer">'
        + '<button class="wm-btn-cancel" onclick="WaiterManager._closeModal()">Cancel</button>'
        + (isReassign ? '<button class="wm-btn-clear" onclick="WaiterManager._modalClear()">Remove Waiter</button>' : '')
        + '<button class="wm-btn-confirm" id="wm-confirm" onclick="WaiterManager._modalConfirm()">'
        + (isReassign ? 'Reassign' : 'Assign') + '</button>'
        + '</div>'
        + '</div>'
        + '</div>';

      // Inject/replace modal
      var old = document.getElementById('wm-overlay');
      if (old) old.remove();
      var tmp = document.createElement('div');
      tmp.innerHTML = modalHtml;
      document.body.appendChild(tmp.firstElementChild);

      // Store context on the modal element for confirm handler
      var overlay = document.getElementById('wm-overlay');
      overlay._wmTableId    = tableId;
      overlay._wmIsReassign = isReassign;
      overlay._wmSelected   = currentId || '';
      overlay._wmOnAssigned = opts.onAssigned || null;
    },

    // ── Internal modal helpers (called by onclick attributes) ─────────────────

    _modalSelect: function (waiterId) {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      overlay._wmSelected = waiterId;
      // Update visual selection
      var items = document.querySelectorAll('#wm-overlay .wm-waiter-item');
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var isThis = (item.dataset.id === waiterId);
        item.classList.toggle('wm-selected', isThis);
        // Update checkmark
        var check = item.querySelector('.wm-check');
        if (isThis && !check) {
          var chk = document.createElement('span');
          chk.className = 'wm-check';
          chk.textContent = '✓';
          item.appendChild(chk);
        } else if (!isThis && check) {
          check.remove();
        }
      }
    },

    _modalConfirm: function () {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      var tableId    = overlay._wmTableId;
      var selected   = overlay._wmSelected;
      var isReassign = overlay._wmIsReassign;
      var onAssigned = overlay._wmOnAssigned;

      if (!selected) {
        var confirmBtn = document.getElementById('wm-confirm');
        if (confirmBtn) {
          confirmBtn.textContent = 'Select a waiter first!';
          setTimeout(function () {
            if (confirmBtn) confirmBtn.textContent = isReassign ? 'Reassign' : 'Assign';
          }, 1500);
        }
        return;
      }

      var assignment = isReassign
        ? WaiterManager.reassign(tableId, selected)
        : WaiterManager.assign(tableId, selected);

      WaiterManager._closeModal();
      if (typeof onAssigned === 'function') onAssigned(assignment);
    },

    _modalClear: function () {
      var overlay = document.getElementById('wm-overlay');
      if (!overlay) return;
      var tableId    = overlay._wmTableId;
      var onAssigned = overlay._wmOnAssigned;
      WaiterManager.clearAssignment(tableId);
      WaiterManager._closeModal();
      if (typeof onAssigned === 'function') onAssigned(null);
    },

    _closeModal: function () {
      var overlay = document.getElementById('wm-overlay');
      if (overlay) overlay.remove();
    },

  }; // end WaiterManager

  // ─── XSS-safe escaping ───────────────────────────────────────────────────
  function _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ─── Inject modal CSS once ────────────────────────────────────────────────
  var _cssInjected = false;
  function _ensureModalCSS() {
    if (_cssInjected) return;
    _cssInjected = true;
    var style = document.createElement('style');
    style.id  = 'wm-modal-css';
    style.textContent = `
/* ── Waiter Manager Modal — Phase 7F.3.5 ─────────────────────────────── */
.wm-overlay {
  position: fixed; inset: 0; z-index: 9900;
  background: rgba(0,0,0,.55); backdrop-filter: blur(3px);
  display: flex; align-items: center; justify-content: center;
  animation: wm-fadein .15s ease;
}
@keyframes wm-fadein { from { opacity:0 } to { opacity:1 } }

.wm-modal {
  background: var(--card-bg, #1e2230);
  border: 1px solid var(--border, #2d3448);
  border-radius: 16px;
  width: 360px; max-width: 94vw;
  max-height: 80vh;
  display: flex; flex-direction: column;
  box-shadow: 0 24px 60px rgba(0,0,0,.4);
  overflow: hidden;
  animation: wm-slidein .18s ease;
}
@keyframes wm-slidein { from { transform:translateY(12px); opacity:0 } to { transform:translateY(0); opacity:1 } }

.wm-header {
  display: flex; align-items: center; gap: 10px;
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--border, #2d3448);
}
.wm-title {
  display: flex; align-items: center; gap: 8px;
  font-weight: 700; font-size: 15px;
  color: var(--text-primary, #e2e8f0);
  flex: 1;
}
.wm-table-tag {
  background: var(--accent-muted, #1e3a5f);
  color: var(--accent, #60a5fa);
  border-radius: 99px;
  padding: 2px 10px;
  font-size: 12px; font-weight: 600;
}
.wm-close {
  background: none; border: none;
  color: var(--text-muted, #94a3b8);
  font-size: 16px; cursor: pointer;
  width: 28px; height: 28px;
  border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  transition: background .15s, color .15s;
}
.wm-close:hover { background: var(--hover-bg, #2d3448); color: var(--text-primary, #e2e8f0); }

.wm-current-info, .wm-previous-info {
  padding: 8px 18px 0;
  font-size: 12px;
  color: var(--text-muted, #94a3b8);
}
.wm-current-info strong { color: var(--text-primary, #e2e8f0); }

.wm-list {
  flex: 1; overflow-y: auto;
  padding: 10px 12px;
  display: flex; flex-direction: column; gap: 6px;
}
.wm-list::-webkit-scrollbar { width: 4px; }
.wm-list::-webkit-scrollbar-thumb { background: var(--border, #2d3448); border-radius: 4px; }

.wm-waiter-item {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid transparent;
  cursor: pointer;
  transition: background .15s, border-color .15s;
}
.wm-waiter-item:hover { background: var(--hover-bg, #2d3448); }
.wm-waiter-item.wm-selected {
  background: var(--accent-muted, #1e3a5f);
  border-color: var(--accent, #60a5fa);
}

.wm-waiter-avatar {
  width: 38px; height: 38px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 18px;
  border: 1px solid transparent;
  flex-shrink: 0;
}
.wm-waiter-info { flex: 1; display: flex; flex-direction: column; gap: 3px; }
.wm-waiter-name { font-size: 14px; font-weight: 600; color: var(--text-primary, #e2e8f0); }
.wm-waiter-badge { }
.wm-check {
  color: var(--accent, #60a5fa);
  font-size: 16px; font-weight: 700;
}

.wm-no-waiters {
  text-align: center;
  padding: 28px 12px;
  color: var(--text-muted, #94a3b8);
  font-size: 13px;
  line-height: 1.6;
}

.wm-footer {
  display: flex; gap: 8px; align-items: center;
  padding: 12px 16px;
  border-top: 1px solid var(--border, #2d3448);
}
.wm-btn-cancel, .wm-btn-confirm, .wm-btn-clear {
  border: none; border-radius: 8px;
  padding: 8px 16px;
  font-size: 13px; font-weight: 600;
  cursor: pointer;
  transition: opacity .15s, transform .1s;
}
.wm-btn-cancel:active, .wm-btn-confirm:active, .wm-btn-clear:active { transform: scale(.97); }
.wm-btn-cancel {
  background: var(--hover-bg, #2d3448);
  color: var(--text-muted, #94a3b8);
}
.wm-btn-cancel:hover { opacity: .8; }
.wm-btn-clear {
  background: #3d1a1a;
  color: #f87171;
}
.wm-btn-clear:hover { opacity: .85; }
.wm-btn-confirm {
  margin-left: auto;
  background: var(--accent, #60a5fa);
  color: #0f172a;
}
.wm-btn-confirm:hover { opacity: .9; }

/* ── Waiter chip on table cards ──────────────────────────────────────────── */
.waiter-chip {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 12px; font-weight: 600;
  border-radius: 99px;
  padding: 2px 8px;
}
.waiter-chip--assigned {
  background: #fbbf2420;
  color: #fbbf24;
  border: 1px solid #fbbf2440;
}
.waiter-chip--unassigned {
  background: var(--hover-bg, #2d3448);
  color: var(--text-muted, #94a3b8);
  border: 1px solid transparent;
}

/* ── Waiter assign button on table cards ────────────────────────────────── */
.table-assign-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--border, #2d3448);
  border-radius: 8px;
  background: none;
  color: var(--text-muted, #94a3b8);
  font-size: 12px; font-weight: 500;
  cursor: pointer;
  transition: background .15s, color .15s, border-color .15s;
}
.table-assign-btn:hover {
  background: var(--hover-bg, #2d3448);
  color: var(--text-primary, #e2e8f0);
  border-color: var(--accent, #60a5fa);
}
`;
    document.head.appendChild(style);
  }

  // ─── eventBus listeners for live sync ─────────────────────────────────────
  function _initEventListeners() {
    if (typeof eventBus === 'undefined' && typeof global.eventBus === 'undefined') return;
    var bus = global.eventBus || eventBus;
    if (!bus || typeof bus.on !== 'function') return;

    // When staff is updated from Settings, re-validate all assignments
    bus.on('STAFF_UPDATED', function () {
      console.log('[WaiterManager] STAFF_UPDATED — waiter assignments will re-validate on next access.');
    });

    // When a table session is opened/restored (e.g. counter → back to table view),
    // re-sync the localStorage assignment back into the fresh session.
    bus.on('TABLE_SESSION_OPENED', function (payload) {
      if (!payload || !payload.tableId) return;
      var tableId = payload.tableId;
      var lsMap = _loadLS();
      var saved = lsMap[tableId];
      if (saved && saved.waiterId) {
        try {
          if (typeof TableSessionManager !== 'undefined') {
            var sess = TableSessionManager.get(tableId);
            if (sess) {
              TableSessionManager.update(tableId, {
                meta  : { waiter: saved },
                waiter: saved.waiterName || '',
              });
              console.log('[WaiterManager] TABLE_SESSION_OPENED — restored assignment for',
                tableId, '→', saved.waiterName);
            }
          }
        } catch (e) {}
      }
    });

    // When a session is fully closed/settled, clean up localStorage assignment
    bus.on('TABLE_SESSION_CLOSED', function (payload) {
      if (!payload || !payload.tableId) return;
      var map = _loadLS();
      delete map[payload.tableId];
      _saveLS(map);
      console.log('[WaiterManager] TABLE_SESSION_CLOSED — assignment cleared for', payload.tableId);
    });

    // Also clear on payment success (table settled)
    bus.on('PAYMENT_SUCCESS', function (payload) {
      if (!payload || !payload.tableId) return;
      var map = _loadLS();
      delete map[payload.tableId];
      _saveLS(map);
    });
  }

  // ─── Auto-init ────────────────────────────────────────────────────────────
  function _init() {
    _initEventListeners();
    console.log('[WaiterManager] ✅ Phase 7F.3.5 — Waiter Assignment System loaded.');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init);
  } else {
    _init();
  }

  // ─── Expose globally ──────────────────────────────────────────────────────
  global.WaiterManager = WaiterManager;

}(window));

/* ── table-draft-sync.js ── */
// ═══════════════════════════════════════════════════════════════════════════
//  shared/table-draft-sync.js — Phase 53.2: Dine-In Draft Persistence
//  NextGenAutomations POS
//
//  PURPOSE:
//    Bridges dine-in table sessions from localStorage-only to MongoDB-backed
//    so all devices see the same live session state.
//
//  ARCHITECTURE:
//    TableSessionManager (localStorage) ──► table-draft-sync.js ──► MongoDB
//                                              ▲                        │
//                                              │    (Device B loads)    ▼
//                                         counter.js ◄── loadDraftFromServer()
//
//  AUTHORITY MODEL:
//    MongoDB DraftSession is the single source of truth for dine-in.
//    localStorage is a write-through cache only.
//    Takeaway: UNCHANGED — localStorage only, no MongoDB draft.
//
//  LOAD ORDER (must load after table-session-manager.js):
//    1. eventbus.js
//    2. auth.js
//    3. api.js          (provides tfPost, tfGet, tfPatch, tfDelete, tfApiBase)
//    4. session-manager.js
//    5. table-session-manager.js
//    6. table-draft-sync.js   ← THIS FILE
//    7. counter.js / table.js
//
//  PUBLIC API  (window.TableDraftSync):
//    TableDraftSync.pushDraft(tableId, session)  → void  (debounced, 400ms)
//    TableDraftSync.loadDraft(tableId)           → Promise<session|null>
//    TableDraftSync.deleteDraft(tableId)         → void  (fire-and-forget)
//    TableDraftSync.isEnabled()                  → boolean
//    TableDraftSync.setEnabled(bool)             → void
//
//  EVENTS OBSERVED (from TableSessionManager via EventBus):
//    TABLE_CART_UPDATED       — item added/removed/qty changed
//    TABLE_STATUS_CHANGED     — status transitions (running→kot_sent etc.)
//    TABLE_SESSION_OPENED     — first item added, session created
//    TABLE_SESSION_CLOSED     — session destroyed (close/clear/paid)
//    TABLE_COVERS_UPDATED     — cover count changed
//
//  DOES NOT TOUCH:
//    ✗ Takeaway orders (no tableId or tableId === 'Takeaway')
//    ✗ Billing calculations
//    ✗ Settlement / invoice logic
//    ✗ KOT printing
//    ✗ Roles & permissions
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Guard: prevent double-init ─────────────────────────────────────────────
  if (global.TableDraftSync) {
    console.log('[TableDraftSync] Already loaded — skipping re-init.');
    return;
  }

  // ── Config ──────────────────────────────────────────────────────────────────
  var PUSH_DEBOUNCE_MS = 400;   // debounce window for cart mutations
  var API_PATH         = '/api/dine-in-draft';
  var ENABLED          = true;  // master toggle — set false to disable sync

  // ── Internal state ──────────────────────────────────────────────────────────
  var _debounceTimers = {};   // { tableId: timeoutId }
  var _inFlight       = {};   // { tableId: boolean }  — prevent race conditions

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _isDineIn(tableId) {
    // Takeaway indicators: no tableId, empty string, or literal 'Takeaway'
    return !!(tableId && tableId !== 'Takeaway' && tableId !== '');
  }

  function _apiBase() {
    if (typeof tfApiBase === 'function') return tfApiBase();
    return (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000'
      : global.location.origin;
  }

  function _token() {
    if (typeof getToken === 'function') return getToken();
    return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
  }

  function _headers() {
    return {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + _token(),
    };
  }

  // ── Push draft to MongoDB (debounced per table) ─────────────────────────────

  /**
   * Immediately pushes the session snapshot to MongoDB.
   * Called after the debounce timer fires or forced (e.g. on status change).
   *
   * @param {string} tableId
   * @param {Object} session — full TableSessionManager session object
   */
  function _pushNow(tableId, session) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session || !session.tableId) return;

    // Prevent concurrent requests for the same table
    if (_inFlight[tableId]) {
      // Reschedule after a short delay so this write isn't lost
      clearTimeout(_debounceTimers[tableId]);
      _debounceTimers[tableId] = setTimeout(function () {
        _pushNow(tableId, session);
      }, 300);
      return;
    }

    _inFlight[tableId] = true;

    // Build the draft payload — include everything a Device B needs to
    // fully reconstruct the session without touching billing logic.
    var payload = {
      tableId:       session.tableId,
      sessionId:     session.sessionId || '',
      status:        session.status || 'available',
      startedAt:     session.startedAt || null,
      updatedAt:     session.updatedAt || Date.now(),
      cart:          Array.isArray(session.cart) ? session.cart : [],
      meta:          session.meta || {},
      subtotal:      session.subtotal || 0,
      gst:           session.gst || 0,
      amount:        session.amount || 0,
      finalTotal:    session.finalTotal || session.amount || 0,
      covers:        session.covers || 0,
      waiter:        session.waiter || '',
      pricing:       session.pricing || null,
      billPrinted:   session.billPrinted || false,
      billNumber:    session.billNumber || '',
      orderId:       session.orderId || '',
      paymentStatus: session.paymentStatus || 'unpaid',
      kitchen:       session.kitchen || null,
    };

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'PUT',
      headers: _headers(),
      body:    JSON.stringify(payload),
    })
    .then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          console.warn('[TableDraftSync] Push failed for', tableId, '— HTTP', res.status, t.slice(0, 100));
        });
      }
      console.log('[TableDraftSync] ✅ Draft pushed to MongoDB —', tableId,
        '| status:', payload.status, '| items:', payload.cart.length,
        '| ₹' + payload.amount);
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Network error pushing draft for', tableId, ':', err.message);
    })
    .finally(function () {
      _inFlight[tableId] = false;
    });
  }

  /**
   * Debounced push — coalesces rapid cart mutations into a single API call.
   * Status transitions (kot_sent, printed, etc.) bypass debounce for immediacy.
   *
   * @param {string}  tableId
   * @param {Object}  session
   * @param {boolean} [immediate=false]  — skip debounce for status changes
   */
  function pushDraft(tableId, session, immediate) {
    if (!ENABLED || !_isDineIn(tableId)) return;
    if (!session) {
      // Try to read from TableSessionManager if no session provided
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        session = global.TableSessionManager.get(tableId);
      }
    }
    if (!session) return;

    clearTimeout(_debounceTimers[tableId]);

    if (immediate) {
      _pushNow(tableId, session);
    } else {
      _debounceTimers[tableId] = setTimeout(function () {
        // Re-read latest session at fire time so we get the most up-to-date cart
        var latestSession = session;
        if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
          latestSession = global.TableSessionManager.get(tableId) || session;
        }
        _pushNow(tableId, latestSession);
      }, PUSH_DEBOUNCE_MS);
    }
  }

  // ── Load draft from MongoDB ──────────────────────────────────────────────────

  /**
   * Fetch a draft session from MongoDB for the given table.
   * Returns a Promise that resolves to the session object or null.
   *
   * Used by counter.js on load: if the local localStorage session is empty,
   * this fetches any existing session from another device.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>}
   */
  function loadDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    return fetch(url, {
      method:  'GET',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.status === 404) return null;  // no draft — table was available
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (data) {
      if (!data || !data.draft) return null;
      console.log('[TableDraftSync] 📥 Draft loaded from MongoDB —', tableId,
        '| status:', data.draft.status,
        '| items:', (data.draft.cart || []).length,
        '| ₹' + (data.draft.amount || 0),
        '| waiter:', data.draft.waiter || '(none)');
      return data.draft;
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Could not load draft for', tableId, ':', err.message);
      return null;
    });
  }

  // ── Delete draft from MongoDB ────────────────────────────────────────────────

  /**
   * Delete the MongoDB draft for a table (called when session is closed/paid).
   * Fire-and-forget — errors are logged but never surfaced to UI.
   *
   * @param {string} tableId
   */
  function deleteDraft(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return;

    // Cancel any pending push for this table
    clearTimeout(_debounceTimers[tableId]);
    delete _debounceTimers[tableId];
    delete _inFlight[tableId];

    // Phase 53.2 FIX: also wipe localStorage so startupPush cannot
    // re-push the draft back to MongoDB after a manual/programmatic delete.
    try {
      var lsKey = 'tf_table_session:' + tableId;
      localStorage.removeItem(lsKey);
      console.log('[TableDraftSync] 🗑️  Local session cleared —', tableId);
    } catch (_e) {}

    var url = _apiBase() + API_PATH + '/' + encodeURIComponent(tableId);

    fetch(url, {
      method:  'DELETE',
      headers: _headers(),
    })
    .then(function (res) {
      if (res.ok || res.status === 404) {
        console.log('[TableDraftSync] 🗑️  Draft deleted from MongoDB —', tableId);
      } else {
        console.warn('[TableDraftSync] Delete failed for', tableId, '— HTTP', res.status);
      }
    })
    .catch(function (err) {
      console.warn('[TableDraftSync] Network error deleting draft for', tableId, ':', err.message);
    });
  }

  // ── EventBus listener hooks ──────────────────────────────────────────────────
  // These hooks observe TableSessionManager events and sync to MongoDB.
  // All hooks are dine-in only — takeaway events are silently ignored.

  function _attachEventListeners() {
    // Helper to attach to either EventBus or eventBus (both conventions used)
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      // EventBus not yet loaded — retry shortly
      setTimeout(_attachEventListeners, 200);
      return;
    }

    // ── Cart mutations (debounced push) ──────────────────────────────────────
    bus.on('TABLE_CART_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);  // read latest from TSM, debounced
    });

    // ── Status transitions (immediate push — critical state changes) ─────────
    bus.on('TABLE_STATUS_CHANGED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;

      var closedStatuses = ['paid'];  // 'available' handled by CLOSED event
      if (payload.status === 'available') {
        // Table freed — delete the draft
        deleteDraft(payload.tableId);
        return;
      }
      if (closedStatuses.indexOf(payload.status) !== -1) {
        // Paid — delete draft (order has been persisted via placeOrder)
        deleteDraft(payload.tableId);
        return;
      }
      // All other transitions (running, kot_sent, printed, pending, on_hold)
      // push immediately so Device B sees the new status without delay
      pushDraft(payload.tableId, null, true);
    });

    // ── Session opened (first item added) ─────────────────────────────────────
    bus.on('TABLE_SESSION_OPENED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Session closed (clear table / payment complete) ───────────────────────
    bus.on('TABLE_SESSION_CLOSED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      deleteDraft(payload.tableId);
    });

    // ── Covers updated ────────────────────────────────────────────────────────
    bus.on('TABLE_COVERS_UPDATED', function (payload) {
      if (!payload || !payload.tableId) return;
      if (!_isDineIn(payload.tableId)) return;
      pushDraft(payload.tableId, null, false);
    });

    // ── Transfer: source deleted, target pushed ────────────────────────────────
    bus.on('TABLE_TRANSFERRED', function (payload) {
      if (!payload) return;
      if (payload.fromTableId && _isDineIn(payload.fromTableId)) {
        deleteDraft(payload.fromTableId);
      }
      if (payload.toTableId && _isDineIn(payload.toTableId)) {
        pushDraft(payload.toTableId, null, true);
      }
    });

    // ── Discount / charges applied ────────────────────────────────────────────
    bus.on('DISCOUNT_APPLIED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('DISCOUNT_REMOVED',    function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_APPLIED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('CHARGE_REMOVED',      function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('ITEM_DISCOUNT_APPLIED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, false); });
    bus.on('KITCHEN_STATUS_UPDATED', function (p) { if (p && p.tableId && _isDineIn(p.tableId)) pushDraft(p.tableId, null, true); });

    // ── Merge complete — primary table updated, secondaries deleted ───────────
    bus.on('TABLE_MERGED', function (payload) {
      if (!payload) return;
      if (payload.primaryTableId && _isDineIn(payload.primaryTableId)) {
        pushDraft(payload.primaryTableId, null, true);
      }
      if (Array.isArray(payload.mergedTableIds)) {
        payload.mergedTableIds.forEach(function (id) {
          if (_isDineIn(id)) deleteDraft(id);
        });
      }
    });

    console.log('[TableDraftSync] ✅ EventBus listeners attached — monitoring dine-in session events.');
  }

  // ── Hydrate localStorage from a MongoDB draft ──────────────────────────────

  /**
   * Given a draft object returned from loadDraft(), write it into
   * TableSessionManager (localStorage) so counter.js can restore normally.
   *
   * This is the key Device B path:
   *   loadDraft() → hydrateLocal() → counter.js reads localStorage → UI populated
   *
   * @param {string} tableId
   * @param {Object} draft  — draft object from MongoDB
   * @returns {boolean} true if hydrated, false if skipped
   */
  function hydrateLocal(tableId, draft) {
    if (!draft || !draft.cart) return false;
    if (!global.TableSessionManager || typeof global.TableSessionManager.open !== 'function') {
      console.warn('[TableDraftSync] hydrateLocal: TableSessionManager not loaded');
      return false;
    }

    // Phase 53.2 FIX: prefer whichever copy is newer (server or local).
    // Old logic blindly skipped hydration if ANY local items existed — this
    // caused Device B to show stale "running" status with 0 items because its
    // localStorage had an older/empty session that blocked the server draft.
    var existing = global.TableSessionManager.get(tableId);
    if (existing && existing.cart && existing.cart.length > 0) {
      var localTs  = existing.updatedAt  || 0;
      var serverTs = draft.updatedAt     || 0;
      if (localTs >= serverTs) {
        // Local is current — skip (Device A is active on this same device)
        console.log('[TableDraftSync] hydrateLocal skipped — local is newer for', tableId,
          '| local:', localTs, '>= server:', serverTs);
        return false;
      }
      // Server is newer — overwrite stale local data (cross-device restore)
      console.log('[TableDraftSync] hydrateLocal overwriting stale local with server draft for', tableId,
        '| server:', serverTs, '> local:', localTs);
    }

    // Write draft into localStorage via a direct storage write
    // (bypass TableSessionManager.open/saveCart to avoid triggering
    //  push-back events, which would create a feedback loop)
    try {
      var key = 'tf_table_session:' + tableId;
      var toStore = {
        tableId:       draft.tableId       || tableId,
        sessionId:     draft.sessionId     || ('RC' + Date.now().toString(36).toUpperCase()),
        status:        draft.status        || 'running',
        startedAt:     draft.startedAt     || null,
        updatedAt:     draft.updatedAt     || Date.now(),
        cart:          Array.isArray(draft.cart) ? draft.cart : [],
        meta:          draft.meta          || {},
        subtotal:      draft.subtotal      || 0,
        gst:           draft.gst           || 0,
        amount:        draft.amount        || 0,
        finalTotal:    draft.finalTotal    || draft.amount || 0,
        covers:        draft.covers        || 0,
        waiter:        draft.waiter        || '',
        pricing:       draft.pricing       || null,
        billPrinted:   draft.billPrinted   || false,
        billNumber:    draft.billNumber    || '',
        orderId:       draft.orderId       || '',
        paymentStatus: draft.paymentStatus || 'unpaid',
        kitchen:       draft.kitchen       || null,
        _hydratedFromDraft: true,   // flag so counter.js can detect cross-device restore
        _hydratedAt: Date.now(),
      };
      localStorage.setItem(key, JSON.stringify(toStore));
      console.log('[TableDraftSync] ✅ Hydrated local session from MongoDB draft —', tableId,
        '| status:', toStore.status,
        '| items:', toStore.cart.length,
        '| waiter:', toStore.waiter || '(none)',
        '| covers:', toStore.covers,
        '| ₹' + toStore.amount);
      return true;
    } catch (e) {
      console.warn('[TableDraftSync] hydrateLocal write error for', tableId, ':', e.message);
      return false;
    }
  }

  /**
   * Full cross-device restore flow:
   *   1. Check if local session exists and has items → if yes, skip (local wins)
   *   2. Fetch draft from MongoDB
   *   3. If found, write to localStorage (hydrateLocal)
   *   4. Return the hydrated session (or null)
   *
   * This is the primary entry point for counter.js on load.
   *
   * @param {string} tableId
   * @returns {Promise<Object|null>} — the draft session, or null if nothing found
   */
  function restoreFromServer(tableId) {
    if (!ENABLED || !_isDineIn(tableId)) return Promise.resolve(null);

    return loadDraft(tableId).then(function (draft) {
      if (!draft || !draft.cart || draft.cart.length === 0) return null;

      // Compare updatedAt: if MongoDB draft is newer than local, use it.
      var local = null;
      if (global.TableSessionManager && typeof global.TableSessionManager.get === 'function') {
        local = global.TableSessionManager.get(tableId);
      }
      var localUpdatedAt  = (local && local.updatedAt)  ? local.updatedAt  : 0;
      var serverUpdatedAt = (draft && draft.updatedAt)  ? draft.updatedAt  : 0;

      if (local && local.cart && local.cart.length > 0 && localUpdatedAt >= serverUpdatedAt) {
        console.log('[TableDraftSync] restoreFromServer: local is current — skipping for', tableId);
        return null;
      }

      console.log('[TableDraftSync] restoreFromServer: server draft newer — hydrating', tableId,
        '| server:', serverUpdatedAt, '| local:', localUpdatedAt);
      var ok = hydrateLocal(tableId, draft);
      return ok ? draft : null;
    });
  }

  // ── Live sync (Device B) ──────────────────────────────────────────────────
  // Phase 64.0: SSE-based — replaces 4s polling (POLL_INTERVAL_MS).
  // Connects to /api/counter/events and listens for draft:updated / draft:cleared.
  // On draft:updated: fetches full draft via restoreFromServer() and applies to UI.
  // On draft:cleared: fires local TABLE_SESSION_CLOSED so UI goes to available.
  // EventSource auto-reconnects on network interruption — no manual retry needed.
  // A 60s watchdog forces reconnect if no ping received (proxy/idle timeout guard).

  var _sseEs          = null;   // EventSource instance
  var _sseTableId     = null;   // currently watched table
  var _sseLastPing    = 0;      // last ping timestamp for watchdog
  var _sseWatchdog    = null;   // setInterval for reconnect watchdog

  function _connectDraftSse(tableId) {
    // Close any existing connection first
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }

    var token = _token();
    if (!token) {
      console.warn('[TableDraftSync] No token — SSE not started for', tableId);
      return;
    }

    var url = _apiBase() + '/api/counter/events?token=' + encodeURIComponent(token);
    _sseEs = new global.EventSource(url);

    _sseEs.addEventListener('draft:updated', function (e) {
      try {
        var data = JSON.parse(e.data);
        // Only act on events for our currently watched table
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // SSE payload is metadata only — fetch full draft from server
        restoreFromServer(_sseTableId).then(function (draft) {
          if (!draft) return;
          _applyDraftToUI(_sseTableId, draft);
        });
      } catch (err) {
        console.warn('[TableDraftSync] draft:updated parse error:', err.message);
      }
    });

    _sseEs.addEventListener('draft:cleared', function (e) {
      try {
        var data = JSON.parse(e.data);
        if (!data.tableId || data.tableId !== _sseTableId) return;

        // Another device cleared this table — wipe local and notify UI
        try { localStorage.removeItem('tf_table_session:' + _sseTableId); } catch (_e) {}
        var bus = global.EventBus || global.eventBus;
        if (bus && typeof bus.emit === 'function') {
          bus.emit('TABLE_SESSION_CLOSED',  { tableId: _sseTableId, reason: 'remote_clear' });
          bus.emit('TABLE_STATUS_CHANGED',  { tableId: _sseTableId, status: 'available' });
        }
        console.log('[TableDraftSync] SSE draft:cleared — local session wiped for', _sseTableId);
      } catch (err) {
        console.warn('[TableDraftSync] draft:cleared parse error:', err.message);
      }
    });

    _sseEs.addEventListener('ping', function () {
      _sseLastPing = Date.now();
    });

    _sseEs.onerror = function () {
      // EventSource will auto-reconnect; log only
      console.warn('[TableDraftSync] SSE error — EventSource will auto-reconnect for', tableId);
    };

    // 60s watchdog: if no ping received, force-reconnect (handles silent proxy drops)
    _sseLastPing = Date.now();
    _sseWatchdog = setInterval(function () {
      if (_sseLastPing && (Date.now() - _sseLastPing) > 60000) {
        console.warn('[TableDraftSync] SSE watchdog: no ping in 60s — reconnecting for', _sseTableId);
        if (_sseTableId) _connectDraftSse(_sseTableId);
      }
    }, 30000);

    console.log('[TableDraftSync] SSE started for table', tableId, '| /api/counter/events');
  }

  function startPolling(tableId) {
    stopPolling();
    if (!ENABLED || !_isDineIn(tableId)) return;
    _sseTableId = tableId;
    _connectDraftSse(tableId);
  }

  function stopPolling() {
    if (_sseEs) {
      try { _sseEs.close(); } catch (_) {}
      _sseEs = null;
    }
    if (_sseWatchdog) { clearInterval(_sseWatchdog); _sseWatchdog = null; }
    _sseTableId  = null;
    _sseLastPing = 0;
    console.log('[TableDraftSync] SSE stopped');
  }

  function _applyDraftToUI(tableId, draft) {
    try {
      if (typeof selectedItems !== 'undefined' && Array.isArray(draft.cart)) {
        selectedItems = draft.cart.slice();
      }
      hydrateLocal(tableId, draft);

      if (typeof brandSub !== 'undefined' && brandSub) {
        if (draft.status === 'kot_sent') {
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  KOT Sent';
          brandSub.style.color = '#eab308';
        } else if (draft.status === 'printed') {
          var _bref = draft.billNumber ? ('  #' + draft.billNumber) : '';
          brandSub.textContent = 'Dine In ' + String.fromCharCode(8212) + ' Table ' + tableId + '  Bill Printed' + _bref;
          brandSub.style.color = '#60a5fa';
        }
      }

      if (typeof _syncUI === 'function')                         _syncUI();
      if (typeof _refreshSettleButtonVisibility === 'function')  _refreshSettleButtonVisibility();
      if (typeof _updateLifecycleButtons === 'function')         _updateLifecycleButtons();

      console.log('[TableDraftSync] Poll: UI updated from server for', tableId,
        '| items:', draft.cart.length, '| status:', draft.status);
    } catch (e) {
      console.warn('[TableDraftSync] Poll: UI update error:', e.message);
    }
  }

  // ── Enable / disable ─────────────────────────────────────────────────────────

  function isEnabled() { return ENABLED; }

  function setEnabled(val) {
    ENABLED = !!val;
    console.log('[TableDraftSync] Sync ' + (ENABLED ? 'ENABLED' : 'DISABLED'));
  }

  // ── Init ─────────────────────────────────────────────────────────────────────

  // Attach listeners immediately — EventBus is loaded before this file.
  // Retry if not ready yet.
  function _init() {
    var bus = global.EventBus || global.eventBus;
    if (!bus || typeof bus.on !== 'function') {
      setTimeout(_init, 100);
      return;
    }
    _attachEventListeners();

    // Startup push: push any already-active dine-in sessions on page load.
    // Phase 53.2 FIX: first verify MongoDB — if no server draft exists for a
    // tableId, wipe local storage instead of blindly re-pushing stale data.
    setTimeout(function () {
      try {
        var PREFIX = 'tf_table_session:';
        var localTables = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k || k.indexOf(PREFIX) !== 0) continue;
          var tid = k.slice(PREFIX.length);
          if (!_isDineIn(tid)) continue;
          var s = null;
          try { s = JSON.parse(localStorage.getItem(k)); } catch (_e) {}
          if (s && Array.isArray(s.cart) && s.cart.length > 0) {
            localTables.push({ tableId: tid, session: s });
          }
        }

        if (localTables.length === 0) return;

        // Fetch all active MongoDB drafts first, then decide per table
        fetch(_apiBase() + API_PATH, { method: 'GET', headers: _headers() })
          .then(function (res) { return res.ok ? res.json() : { drafts: [] }; })
          .then(function (data) {
            var serverIds = {};
            var list = (data && Array.isArray(data.drafts)) ? data.drafts : [];
            list.forEach(function (d) { serverIds[d.tableId] = true; });

            localTables.forEach(function (entry) {
              if (serverIds[entry.tableId]) {
                // MongoDB has this draft — push local to stay in sync
                console.log('[TableDraftSync] Startup push for', entry.tableId,
                  '| items:', entry.session.cart.length, '| status:', entry.session.status);
                pushDraft(entry.tableId, entry.session, false);
              } else {
                // No MongoDB draft — stale local data, delete it
                console.log('[TableDraftSync] Startup: no server draft for', entry.tableId,
                  '— clearing stale local session.');
                try { localStorage.removeItem(PREFIX + entry.tableId); } catch (_e) {}
              }
            });
          })
          .catch(function (err) {
            // Network error — fall back to push to avoid data loss
            console.warn('[TableDraftSync] Startup fetch error, falling back to push:', err.message);
            localTables.forEach(function (entry) {
              pushDraft(entry.tableId, entry.session, false);
            });
          });
      } catch (e) {
        console.warn('[TableDraftSync] Startup push error:', e.message);
      }
    }, 600);
  }

  _init();

  // ── Expose globally ───────────────────────────────────────────────────────────
  global.TableDraftSync = {
    pushDraft:          pushDraft,
    loadDraft:          loadDraft,
    deleteDraft:        deleteDraft,
    hydrateLocal:       hydrateLocal,
    restoreFromServer:  restoreFromServer,
    startPolling:       startPolling,
    stopPolling:        stopPolling,
    isEnabled:          isEnabled,
    setEnabled:         setEnabled,
  };

  console.log('[TableDraftSync] ✅ Phase 64.0 — Dine-In Draft Persistence loaded (SSE-based sync).',
    '| Takeaway: unchanged | Dine-in: MongoDB-backed + SSE real-time');

}(window));