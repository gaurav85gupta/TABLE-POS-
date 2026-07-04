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