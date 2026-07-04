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