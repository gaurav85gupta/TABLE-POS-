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
    console.log('[InvoiceLifecycle] Already loaded (Phase 7H.DB) — skipping re-init.');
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
      console.log('[InvoiceLifecycle] ' + msg, data);
    } else {
      console.log('[InvoiceLifecycle] ' + msg);
    }
  }

  function _warn(msg, data) {
    if (data !== undefined) {
      console.warn('[InvoiceLifecycle] ' + msg, data);
    } else {
      console.warn('[InvoiceLifecycle] ' + msg);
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
          console.log('[CASHIER PIPELINE] ILM._getCurrentCashier — CurrentStaff:', _op.name);
          return _op.name;
        }
      }
    } catch (_) {}

    // 2. TFSession.current() — live session snapshot
    try {
      if (typeof TFSession !== 'undefined') {
        var _sess = TFSession.current();
        if (_sess && _sess.userId) {
          console.log('[CASHIER PIPELINE] ILM._getCurrentCashier — TFSession userId:', _sess.userId);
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
            console.log('[CASHIER PIPELINE] ILM._getCurrentCashier — TF_ROLE_CONTEXT/tf_user:', _ctxName);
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
          console.log('[CASHIER PIPELINE] ILM._getCurrentCashier — tf_user localStorage:', name);
          return name;
        }
      }
    } catch (e) {}

    // 5. Legacy globals
    if (typeof currentUserName !== 'undefined' && currentUserName) return currentUserName;
    var legacyId = localStorage.getItem('tf_user_id') || localStorage.getItem('userName') || '';
    if (legacyId) return legacyId;

    console.warn('[CASHIER PIPELINE] ILM._getCurrentCashier — no authenticated user found');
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
            console.log('[SEQUENCE UPDATE] Invoice sequence from server → ' + data.seq + ' (FY: ' + fy + ')');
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
      console.log('[ORDER ID] ' + orderId);
      console.log('[INVOICE NUMBER] ' + existing.invoiceNumber);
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

      console.log('[INVOICE ENGINE] Sequence slot acquired: seq=' + seq + ' FY=' + fy);
      console.log('[INVOICE GENERATED] ' + invoiceNumber + ' for orderId=' + orderId);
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

      console.log('[ORDER ID] ' + orderId);
      console.log('[INVOICE NUMBER] ' + invoiceNumber);
      console.log('[PRINT SEQUENCE] PRINT #1');
      console.log('[INVOICE LINKAGE] orderId=' + orderId + ' ↔ invoice=' + invoiceNumber);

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
    console.log('[PRINT COUNT UPDATE] invoice=' + invoiceNumber + ' printCount=' + count + ' label=' + label);
    console.log('[REPRINT AUDIT] cashier=' + who + ' | invoice=' + invoiceNumber + ' | count=' + count + ' | ts=' + new Date(now).toISOString());
    console.log('[ORDER ID LINK] orderId=' + record.orderId + ' ↔ invoice=' + invoiceNumber + ' | ' + label);
    console.log('[LEDGER REPRINT UPDATE] triggering — invoice=' + invoiceNumber + ' printCount=' + count);
    // (legacy tags kept for backward compat)
    console.log('[REPRINT TRACK] ' + label + ' — invoice=' + invoiceNumber + ' cashier=' + who);
    console.log('[PRINT SEQUENCE] ' + label);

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

    console.log('[INVOICE NUMBER] ' + invoiceNumber + ' — STATUS: CANCELLED');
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
      console.log('[INVOICE LINKAGE] findByInvoiceNumber: ' + invoiceNumber + ' → orderId=' + record.orderId);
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
      console.log('[INVOICE LINKAGE] findByOrderId: ' + orderId + ' → invoice=' + record.invoiceNumber);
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
    console.log('[INVOICE RESTORE] In-memory sequence = ' + _memSeq + ' (FY: ' + _memFy + ')');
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

      console.log('[INVOICE ENGINE] Reservation created: ' + invNum + ' (resId=' + resId + ')');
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

    console.log('[INVOICE GENERATED] ' + record.invoiceNumber + ' confirmed for orderId=' + orderId);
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

    console.log('[INVOICE ENGINE] Reservation cancelled: ' + reservationId + ' (' + res.invoiceNumber + ') — seq slot consumed, not reused');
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