// ═══════════════════════════════════════════════════════════════════════════
//  shared/customer-intelligence-engine.js — TableFlow Phase 7H.11
//  Customer Intelligence Engine — Soft Identity CRM Runtime
//
//  ARCHITECTURE:
//    Centralized in-memory customer intelligence store.
//    Mobile-first identity matching with name fallback.
//    No hard IDs, no login, no account registration required.
//    Future-ready: identityKey structure supports optional customerId injection.
//
//  SOFT IDENTITY ENGINE:
//    Primary key  → normalized mobile number (10-digit, stripped of +91/spaces)
//    Fallback key → normalized lowercase name (when no mobile present)
//    identityKey  → "mob:9876543210" | "name:rahul" | "anon:<timestamp>"
//
//  DATA SOURCES:
//    Finalized invoices, payment lifecycle events, order lifecycle,
//    BILL_SAVED, PAYMENT_SUCCESS, INVOICE_REPRINTED, ORDER_CANCELLED
//
//  RESPONSIBILITIES:
//    • Build + maintain per-customer intelligence profiles
//    • Detect repeat customers automatically
//    • Track visit count, lifetime spend, avg order value
//    • Track favorite items (ordered by frequency per customer)
//    • Track payment behavior (cash/UPI/split/unpaid/refunds/reprints)
//    • Emit lifecycle events via eventBus
//    • Provide lookupByMobile() for counter integration
//    • Provide riskEngine() for fraud/abuse detection
//    • Expose aggregate stats for Intelligence → Customers stat cards
//
//  LOAD ORDER (add to intelligence.html and counter.html):
//    1. eventbus.js
//    2. shared/customer-intelligence-engine.js   ← this file
//    3. intelligence.js / counter.js
//
//  SAFETY RULES:
//    ✗ Does NOT touch invoice runtime, payment lifecycle, print engine
//    ✗ Does NOT modify dashboard.js, analytics runtime, ledger
//    ✗ Does NOT create duplicate customer profiles (identity dedup built-in)
//    ✗ Does NOT create recursive sync loops (one-way event listeners only)
//    ✓ Lightweight localStorage persistence (JSON, Electron-safe)
//    ✓ All operations synchronous except bootstrap restore
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

(function (global) {

  // ── Storage key ──────────────────────────────────────────────────────────
  var STORE_KEY     = 'tf_customer_intelligence_v1';
  var MAX_TIMELINE  = 40;   // max activity events per customer
  var MAX_FAV_ITEMS = 20;   // max item counts tracked per customer
  var ANON_PREFIX   = 'anon:';

  // ── Risk thresholds ───────────────────────────────────────────────────────
  var RISK_THRESHOLDS = {
    excessiveRefunds:  3,   // ≥ 3 refunds → flag
    repeatedReprints:  4,   // ≥ 4 reprints → flag
    unpaidOrders:      3,   // ≥ 3 unpaid → flag
    cancellationAbuse: 4,   // ≥ 4 cancellations → flag
  };

  // ── Customer type thresholds ──────────────────────────────────────────────
  var TYPE_THRESHOLDS = {
    vip:     5000,  // ₹ lifetime spend
    repeat:  2,     // ≥ 2 visits
    risky:   true,  // computed from riskFlags
  };

  // ── In-memory store ───────────────────────────────────────────────────────
  // Shape: { identityKey: CustomerProfile }
  var _store = {};
  var _bootstrapped = false;

  // ── CustomerProfile shape ─────────────────────────────────────────────────
  /*
  {
    identityKey    : "mob:9876543210",
    customerId     : null,              // future: "CUST-00027"
    name           : "Rahul",
    mobile         : "9876543210",
    visitCount     : 3,
    totalSpent     : 810,
    avgOrderValue  : 270,
    lastVisitAt    : "2024-05-24T14:30:00Z",
    firstVisitAt   : "2024-05-20T12:00:00Z",
    favoriteItems  : [ { name:"Chai", count:5 }, { name:"Pizza", count:2 } ],
    paymentBehavior: {
      cashCount    : 2,
      upiCount     : 1,
      splitCount   : 0,
      unpaidCount  : 0,
      refundCount  : 0,
      reprintCount : 0,
      cancelCount  : 0,
    },
    invoiceHistory : [ { invoiceNo, orderId, amount, paymentMethod, ts } ],
    riskFlags      : [],                // e.g. ["excessive_refunds","reprint_abuse"]
    customerType   : "VIP",            // "New"|"Regular"|"VIP"|"Risky"
    activityTimeline: [ { ts, label, icon, amount } ]
  }
  */

  // ═══════════════════════════════════════════════════════════════════════
  //  IDENTITY ENGINE
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Normalize a mobile number to 10-digit string (strips +91, spaces, dashes).
   * Returns '' if not a valid 10-digit number.
   */
  function _normalizeMobile(raw) {
    if (!raw) return '';
    var s = String(raw).replace(/\s+/g, '').replace(/[^0-9]/g, '');
    // strip +91 / 0 prefix
    if (s.length === 12 && s.startsWith('91')) s = s.slice(2);
    if (s.length === 11 && s.startsWith('0'))  s = s.slice(1);
    return s.length === 10 ? s : '';
  }

  /**
   * Derive identityKey from order/payment data.
   * Priority: mobile → name → anon:<ts>
   */
  function _deriveIdentityKey(mobile, name) {
    var m = _normalizeMobile(mobile);
    if (m) return 'mob:' + m;
    var n = (name || '').trim().toLowerCase();
    if (n && n !== 'walk-in customer' && n !== 'guest' && n !== '') {
      return 'name:' + n;
    }
    return ANON_PREFIX + Date.now();
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  PROFILE FACTORY & MUTATION
  // ═══════════════════════════════════════════════════════════════════════

  function _newProfile(identityKey, mobile, name) {
    return {
      identityKey    : identityKey,
      customerId     : null,
      name           : name || 'Guest',
      mobile         : _normalizeMobile(mobile) || '',
      visitCount     : 0,
      totalSpent     : 0,
      avgOrderValue  : 0,
      lastVisitAt    : null,
      firstVisitAt   : null,
      favoriteItems  : [],
      paymentBehavior: {
        cashCount   : 0,
        upiCount    : 0,
        splitCount  : 0,
        unpaidCount : 0,
        refundCount : 0,
        reprintCount: 0,
        cancelCount : 0,
      },
      invoiceHistory  : [],
      riskFlags       : [],
      customerType    : 'New',
      activityTimeline: [],
    };
  }

  /**
   * Get or create a customer profile.
   * @returns {CustomerProfile}
   */
  function _getOrCreate(identityKey, mobile, name) {
    if (!_store[identityKey]) {
      _store[identityKey] = _newProfile(identityKey, mobile, name);
      console.log('[CUSTOMER INTELLIGENCE] New profile created:', identityKey, '—', name || '(no name)');
    } else {
      // Upgrade stale data: fill in mobile/name if profile was created from name fallback
      var p = _store[identityKey];
      if (!p.mobile && _normalizeMobile(mobile)) {
        p.mobile = _normalizeMobile(mobile);
      }
      if (name && name !== 'Walk-in Customer' && name !== 'Guest' && p.name === 'Guest') {
        p.name = name;
      }
    }
    return _store[identityKey];
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  FAVORITE ITEM ENGINE
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Update the per-customer favorite items tracking.
   * @param {CustomerProfile} profile
   * @param {Array} items  — array of { name, qty } or strings
   */
  function _updateFavoriteItems(profile, items) {
    if (!items || !items.length) return;
    var favMap = {};
    profile.favoriteItems.forEach(function (f) { favMap[f.name] = f.count; });

    items.forEach(function (item) {
      var name = (typeof item === 'string') ? item : (item.name || item.itemName || item.item || '');
      var qty  = (typeof item === 'object' && item.qty) ? item.qty : 1;
      if (!name) return;
      favMap[name] = (favMap[name] || 0) + qty;
    });

    // Sort by count descending, cap at MAX_FAV_ITEMS
    profile.favoriteItems = Object.keys(favMap)
      .map(function (n) { return { name: n, count: favMap[n] }; })
      .sort(function (a, b) { return b.count - a.count; })
      .slice(0, MAX_FAV_ITEMS);

    if (profile.favoriteItems.length) {
      console.log('[FAVORITE ITEM UPDATE]', profile.identityKey, '→', profile.favoriteItems[0].name, 'x' + profile.favoriteItems[0].count);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  CUSTOMER TYPE ENGINE
  // ═══════════════════════════════════════════════════════════════════════

  function _computeCustomerType(profile) {
    if (profile.riskFlags && profile.riskFlags.length > 0) return 'Risky';
    if (profile.totalSpent >= TYPE_THRESHOLDS.vip) return 'VIP';
    if (profile.visitCount >= TYPE_THRESHOLDS.repeat) return 'Regular';
    return 'New';
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  RISK ENGINE
  // ═══════════════════════════════════════════════════════════════════════

  function _recomputeRisk(profile) {
    var flags = [];
    var pb = profile.paymentBehavior;
    if (pb.refundCount  >= RISK_THRESHOLDS.excessiveRefunds)  flags.push('excessive_refunds');
    if (pb.reprintCount >= RISK_THRESHOLDS.repeatedReprints)  flags.push('reprint_abuse');
    if (pb.unpaidCount  >= RISK_THRESHOLDS.unpaidOrders)      flags.push('unpaid_orders');
    if (pb.cancelCount  >= RISK_THRESHOLDS.cancellationAbuse) flags.push('cancellation_abuse');

    var prev = profile.riskFlags.slice().sort().join(',');
    profile.riskFlags = flags;
    var next = flags.slice().sort().join(',');

    if (next !== prev && flags.length > 0) {
      console.log('[CUSTOMER RISK]', profile.identityKey, '— flags:', flags.join(', '));
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('CUSTOMER_RISK_FLAGGED', { identityKey: profile.identityKey, flags: flags, name: profile.name });
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  ACTIVITY TIMELINE
  // ═══════════════════════════════════════════════════════════════════════

  function _addTimelineEvent(profile, label, icon, amount) {
    var entry = {
      ts    : new Date().toISOString(),
      label : label,
      icon  : icon || '📋',
      amount: amount || null,
    };
    profile.activityTimeline.unshift(entry);
    if (profile.activityTimeline.length > MAX_TIMELINE) {
      profile.activityTimeline = profile.activityTimeline.slice(0, MAX_TIMELINE);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  CORE: RECORD VISIT
  //  Called on BILL_SAVED / PAYMENT_SUCCESS — the canonical "visit" event.
  // ═══════════════════════════════════════════════════════════════════════

  function recordVisit(payload) {
    if (!payload) return;
    var mobile  = payload.phone || payload.mobile || payload.mobileNumber || '';
    var name    = payload.customer || payload.customerName || payload.name || '';
    var amount  = parseFloat(payload.amount || payload.total || 0) || 0;
    var method  = (payload.payment_method || payload.paymentMethod || payload.payment || 'Cash').toLowerCase();
    var items   = payload.items || payload.orderItems || [];
    var invoiceNo = payload.invoiceNo || payload.invoice_no || payload.billNumber || '';
    var orderId   = payload.order_id || payload.orderId || '';

    var identityKey = _deriveIdentityKey(mobile, name);

    // Skip truly anonymous orders (no mobile, no name, name is generic)
    if (identityKey.startsWith(ANON_PREFIX)) {
      console.log('[CUSTOMER INTELLIGENCE] Skipping anonymous order (no mobile/name)');
      return;
    }

    var isNew = !_store[identityKey];
    var profile = _getOrCreate(identityKey, mobile, name);
    var wasRepeat = profile.visitCount > 0;

    // Update visit counts
    profile.visitCount += 1;
    profile.totalSpent += amount;
    profile.avgOrderValue = profile.visitCount > 0
      ? Math.round(profile.totalSpent / profile.visitCount)
      : 0;

    var now = new Date().toISOString();
    if (!profile.firstVisitAt) profile.firstVisitAt = now;
    profile.lastVisitAt = now;

    // Payment behavior
    if (method.includes('cash'))                   profile.paymentBehavior.cashCount++;
    else if (method.includes('upi') || method.includes('online') || method.includes('card')) profile.paymentBehavior.upiCount++;
    else if (method.includes('split'))             profile.paymentBehavior.splitCount++;

    // Invoice history
    if (invoiceNo || orderId) {
      profile.invoiceHistory.unshift({
        invoiceNo    : invoiceNo,
        orderId      : orderId,
        amount       : amount,
        paymentMethod: method,
        ts           : now,
      });
      if (profile.invoiceHistory.length > 50) {
        profile.invoiceHistory = profile.invoiceHistory.slice(0, 50);
      }
    }

    // Favorite items
    if (Array.isArray(items) && items.length) {
      _updateFavoriteItems(profile, items);
    }

    // Activity timeline
    _addTimelineEvent(profile, 'Paid ₹' + amount.toLocaleString('en-IN'), '💳', amount);

    // Recompute derived fields
    _recomputeRisk(profile);
    profile.customerType = _computeCustomerType(profile);

    // Persist
    _save();

    // EventBus
    if (typeof eventBus !== 'undefined') {
      if (isNew) {
        eventBus.emit('CUSTOMER_CREATED', { identityKey: profile.identityKey, name: profile.name, mobile: profile.mobile });
        console.log('[CUSTOMER PROFILE] Created:', profile.name, '—', identityKey);
      } else {
        eventBus.emit('CUSTOMER_UPDATED', { identityKey: profile.identityKey, name: profile.name, mobile: profile.mobile, visitCount: profile.visitCount });
      }
      if (wasRepeat) {
        eventBus.emit('CUSTOMER_REPEAT_VISIT', { identityKey: profile.identityKey, name: profile.name, visitCount: profile.visitCount, totalSpent: profile.totalSpent });
        console.log('[CUSTOMER VISIT] Repeat visit #' + profile.visitCount + ':', profile.name, '—', identityKey);
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  RECORD REPRINT
  // ═══════════════════════════════════════════════════════════════════════

  function recordReprint(payload) {
    if (!payload) return;
    var mobile = payload.phone || payload.mobile || '';
    var name   = payload.customer || payload.customerName || '';
    var identityKey = _deriveIdentityKey(mobile, name);
    if (identityKey.startsWith(ANON_PREFIX)) return;

    var profile = _store[identityKey];
    if (!profile) return; // only update existing profiles

    profile.paymentBehavior.reprintCount++;
    _addTimelineEvent(profile, 'Invoice reprinted', '🖨️', null);
    _recomputeRisk(profile);
    profile.customerType = _computeCustomerType(profile);
    _save();

    console.log('[CUSTOMER PROFILE] Reprint recorded:', identityKey);
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  RECORD REFUND
  // ═══════════════════════════════════════════════════════════════════════

  function recordRefund(payload) {
    if (!payload) return;
    var mobile = payload.phone || payload.mobile || '';
    var name   = payload.customer || payload.customerName || '';
    var amount = parseFloat(payload.amount || 0) || 0;
    var identityKey = _deriveIdentityKey(mobile, name);
    if (identityKey.startsWith(ANON_PREFIX)) return;

    var profile = _store[identityKey];
    if (!profile) return;

    profile.paymentBehavior.refundCount++;
    _addTimelineEvent(profile, 'Refund issued' + (amount ? ' ₹' + amount.toLocaleString('en-IN') : ''), '↩️', amount);
    _recomputeRisk(profile);
    profile.customerType = _computeCustomerType(profile);
    _save();

    console.log('[CUSTOMER PROFILE] Refund recorded:', identityKey);
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  RECORD CANCELLATION
  // ═══════════════════════════════════════════════════════════════════════

  function recordCancellation(payload) {
    if (!payload) return;
    var mobile = payload.phone || payload.mobile || '';
    var name   = payload.customer || payload.customerName || '';
    var identityKey = _deriveIdentityKey(mobile, name);
    if (identityKey.startsWith(ANON_PREFIX)) return;

    var profile = _store[identityKey];
    if (!profile) return;

    profile.paymentBehavior.cancelCount++;
    _addTimelineEvent(profile, 'Order cancelled', '❌', null);
    _recomputeRisk(profile);
    profile.customerType = _computeCustomerType(profile);
    _save();
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  RECORD PAYMENT UPDATE (e.g. split, UPI after the fact)
  // ═══════════════════════════════════════════════════════════════════════

  function recordPaymentUpdate(payload) {
    if (!payload) return;
    var mobile = payload.phone || payload.mobile || '';
    var name   = payload.customer || payload.customerName || '';
    var identityKey = _deriveIdentityKey(mobile, name);
    if (identityKey.startsWith(ANON_PREFIX)) return;

    var profile = _store[identityKey];
    if (!profile) return;

    _addTimelineEvent(profile, 'Payment updated', '💰', null);
    _save();

    if (typeof eventBus !== 'undefined') {
      eventBus.emit('CUSTOMER_PAYMENT_UPDATED', { identityKey: profile.identityKey, name: profile.name });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  LOOKUP (for counter integration)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Look up a customer profile by mobile number.
   * Used by counter.js on phone input to auto-detect returning customers.
   * @param {string} mobile
   * @returns {CustomerProfile|null}
   */
  function lookupByMobile(mobile) {
    var m = _normalizeMobile(mobile);
    if (!m) return null;
    return _store['mob:' + m] || null;
  }

  /**
   * Look up by name (fallback).
   * @param {string} name
   * @returns {CustomerProfile|null}
   */
  function lookupByName(name) {
    if (!name) return null;
    var key = 'name:' + name.trim().toLowerCase();
    return _store[key] || null;
  }

  /**
   * Look up by either mobile or name.
   * @returns {CustomerProfile|null}
   */
  function lookup(mobile, name) {
    return lookupByMobile(mobile) || lookupByName(name) || null;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  AGGREGATE STATS (for Intelligence stat cards)
  // ═══════════════════════════════════════════════════════════════════════

  function getStats() {
    var profiles = getAllProfiles();
    var total   = profiles.length;
    var repeat  = profiles.filter(function (p) { return p.visitCount >= 2; }).length;
    var vip     = profiles.filter(function (p) { return p.customerType === 'VIP'; }).length;
    var risky   = profiles.filter(function (p) { return p.customerType === 'Risky'; }).length;

    var totalRevenue = profiles.reduce(function (s, p) { return s + (p.totalSpent || 0); }, 0);
    var avgLifetimeSpend = total > 0 ? Math.round(totalRevenue / total) : 0;

    // Top paying customer
    var topPaying = profiles.sort(function (a, b) { return b.totalSpent - a.totalSpent; })[0] || null;

    // Repeat revenue %: revenue from customers with visitCount >= 2 / total
    var repeatRevenue = profiles
      .filter(function (p) { return p.visitCount >= 2; })
      .reduce(function (s, p) { return s + (p.totalSpent || 0); }, 0);
    var repeatRevenuePct = totalRevenue > 0
      ? Math.round((repeatRevenue / totalRevenue) * 100)
      : 0;

    return {
      total          : total,
      repeat         : repeat,
      vip            : vip,
      risky          : risky,
      avgLifetimeSpend: avgLifetimeSpend,
      topPaying      : topPaying,
      repeatRevenuePct: repeatRevenuePct,
      totalRevenue   : totalRevenue,
    };
  }

  /**
   * Return all non-anonymous profiles as an array.
   */
  function getAllProfiles() {
    return Object.keys(_store)
      .filter(function (k) { return !k.startsWith(ANON_PREFIX); })
      .map(function (k) { return _store[k]; });
  }

  /**
   * Search profiles by mobile, name, invoice number, or order ID.
   * @param {string} q
   * @returns {CustomerProfile[]}
   */
  function search(q) {
    if (!q) return getAllProfiles();
    var ql = q.toLowerCase();
    return getAllProfiles().filter(function (p) {
      if (p.mobile && p.mobile.includes(q)) return true;
      if (p.name && p.name.toLowerCase().includes(ql)) return true;
      // Search invoice history
      if (p.invoiceHistory && p.invoiceHistory.some(function (inv) {
        return (inv.invoiceNo && inv.invoiceNo.toLowerCase().includes(ql)) ||
               (inv.orderId   && inv.orderId.toLowerCase().includes(ql));
      })) return true;
      return false;
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  PERSISTENCE
  // ═══════════════════════════════════════════════════════════════════════

  function _save() {
    try {
      // Only persist non-anonymous profiles
      var toSave = {};
      Object.keys(_store).forEach(function (k) {
        if (!k.startsWith(ANON_PREFIX)) toSave[k] = _store[k];
      });
      localStorage.setItem(STORE_KEY, JSON.stringify(toSave));
    } catch (e) {
      console.warn('[CUSTOMER INTELLIGENCE] Persist failed:', e.message);
    }
  }

  function _bootstrap() {
    if (_bootstrapped) return;
    _bootstrapped = true;
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          _store = parsed;
          console.log('[CUSTOMER INTELLIGENCE] Bootstrapped from storage —', Object.keys(_store).length, 'profiles loaded.');
        }
      }
    } catch (e) {
      console.warn('[CUSTOMER INTELLIGENCE] Bootstrap restore failed:', e.message);
      _store = {};
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  EVENTBUS INTEGRATION
  // ═══════════════════════════════════════════════════════════════════════

  function _attachEventListeners() {
    if (typeof eventBus === 'undefined') {
      console.warn('[CUSTOMER INTELLIGENCE] eventBus not available — realtime sync disabled.');
      return;
    }

    // Primary trigger: bill saved with payment → visit recorded
    eventBus.on('BILL_SAVED', function (payload) {
      recordVisit(payload);
    });

    // Payment success also carries full order data
    eventBus.on('PAYMENT_SUCCESS', function (payload) {
      // Avoid double-counting if BILL_SAVED also fired for same order
      // PAYMENT_SUCCESS fires from counter's Razorpay/UPI flow before BILL_SAVED
      // Record visit only if we don't have this order in history already
      if (!payload) return;
      var mobile  = payload.phone || payload.mobile || '';
      var name    = payload.customer || payload.customerName || '';
      var orderId = payload.order_id || payload.orderId || '';
      var identityKey = _deriveIdentityKey(mobile, name);
      if (identityKey.startsWith(ANON_PREFIX)) return;
      var profile = _store[identityKey];
      // If the profile already logged this orderId in invoiceHistory, skip
      if (profile && orderId && profile.invoiceHistory.some(function (inv) {
        return inv.orderId === orderId;
      })) {
        return; // already recorded by BILL_SAVED
      }
      recordVisit(payload);
    });

    // Reprint tracking
    eventBus.on('INVOICE_REPRINTED', function (payload) {
      recordReprint(payload);
    });
    eventBus.on('BILL_REPRINTED', function (payload) {
      recordReprint(payload);
    });

    // Refund tracking
    eventBus.on('ORDER_REFUNDED', function (payload) {
      recordRefund(payload);
    });

    // Cancellation tracking
    eventBus.on('ORDER_CANCELLED', function (payload) {
      recordCancellation(payload);
    });

    // Payment update
    eventBus.on('PAYMENT_UPDATED', function (payload) {
      recordPaymentUpdate(payload);
    });

    console.log('[CUSTOMER INTELLIGENCE] ✅ EventBus listeners attached.');
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  COUNTER INTEGRATION — Phone Lookup Hook
  //
  //  Attaches a debounced input listener to #cp-phone in counter.html.
  //  When a valid 10-digit mobile is entered, checks the local profile
  //  store and shows a customer hint banner below the phone field.
  // ═══════════════════════════════════════════════════════════════════════

  var _counterHintTimer = null;

  function _renderCustomerHint(profile) {
    var hintEl = document.getElementById('cp-customer-hint');
    if (!hintEl) {
      // Create hint element if it doesn't exist
      var phoneWrap = document.querySelector('.cp-phone-wrap') || document.getElementById('cp-phone');
      if (!phoneWrap) return;
      var parent = phoneWrap.closest('.cp-field') || phoneWrap.parentNode;
      if (!parent) return;
      hintEl = document.createElement('div');
      hintEl.id = 'cp-customer-hint';
      hintEl.style.cssText = [
        'margin-top:6px',
        'padding:8px 12px',
        'border-radius:10px',
        'font-size:12px',
        'font-weight:600',
        'display:none',
        'align-items:center',
        'gap:8px',
        'line-height:1.4',
      ].join(';');
      parent.appendChild(hintEl);
    }

    if (!profile) {
      hintEl.style.display = 'none';
      return;
    }

    var typeColors = {
      VIP    : { bg: 'rgba(245,158,11,0.12)', border: 'rgba(245,158,11,0.3)', color: '#f59e0b', icon: '⭐' },
      Regular: { bg: 'rgba(124,58,237,0.10)', border: 'rgba(124,58,237,0.25)', color: '#a78bfa', icon: '🔁' },
      New    : { bg: 'rgba(16,185,129,0.10)', border: 'rgba(16,185,129,0.25)', color: '#34d399', icon: '🆕' },
      Risky  : { bg: 'rgba(220,38,38,0.10)',  border: 'rgba(220,38,38,0.25)',  color: '#f87171', icon: '⚠️' },
    };
    var style = typeColors[profile.customerType] || typeColors.Regular;
    var favItem = profile.favoriteItems && profile.favoriteItems[0]
      ? '· Fav: ' + profile.favoriteItems[0].name
      : '';

    hintEl.style.cssText += [
      ';background:' + style.bg,
      'border:1px solid ' + style.border,
      'color:' + style.color,
    ].join(';');
    hintEl.style.display = 'flex';
    hintEl.innerHTML =
      '<span style="font-size:15px">' + style.icon + '</span>' +
      '<div>' +
        '<div>' + profile.name + ' — ' + profile.customerType +
          (profile.visitCount > 1 ? ' · ' + profile.visitCount + ' visits' : '') +
          (profile.totalSpent > 0 ? ' · ₹' + profile.totalSpent.toLocaleString('en-IN') : '') +
        '</div>' +
        (favItem ? '<div style="font-size:11px;opacity:0.8">' + favItem + '</div>' : '') +
      '</div>';

    // Auto-fill name field if it's empty
    var nameEl = document.getElementById('cp-name');
    if (nameEl && !nameEl.value.trim()) {
      nameEl.value = profile.name;
      // Trigger sync so session.meta picks it up
      if (typeof _cpSyncMeta === 'function') _cpSyncMeta();
    }

    console.log('[CUSTOMER INTELLIGENCE] Counter: detected returning customer —', profile.name, '(', profile.customerType, ')');
  }

  function _attachCounterPhoneListener() {
    // Use event delegation — cp-phone may not exist yet at DOMContentLoaded
    document.addEventListener('input', function (e) {
      if (!e.target || e.target.id !== 'cp-phone') return;
      var val = e.target.value.trim();

      // Clear hint on short/empty input
      if (val.length < 10) {
        var hintEl = document.getElementById('cp-customer-hint');
        if (hintEl) hintEl.style.display = 'none';
        return;
      }

      clearTimeout(_counterHintTimer);
      _counterHintTimer = setTimeout(function () {
        var profile = lookupByMobile(val);
        _renderCustomerHint(profile);
      }, 350); // debounce 350 ms
    });

    // Clear hint when phone field is cleared
    document.addEventListener('input', function (e) {
      if (!e.target || e.target.id !== 'cp-phone') return;
      if (!e.target.value.trim()) {
        var hintEl = document.getElementById('cp-customer-hint');
        if (hintEl) hintEl.style.display = 'none';
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  INTELLIGENCE PAGE INTEGRATION
  //  Provides enriched data for stat cards + table columns
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Map CustomerProfile to the shape expected by intelligence.js's CRM_CUSTOMERS.
   * Merges local intelligence data onto a backend customer record.
   * @param {object} backendCustomer  — from AnalyticsAPI.fetchCustomerIntelligence
   * @returns {object}
   */
  function enrichCustomer(backendCustomer) {
    if (!backendCustomer) return backendCustomer;
    var mobile = backendCustomer.phone || backendCustomer.mobile || '';
    var name   = backendCustomer.name  || '';
    var local  = lookup(mobile, name);
    if (!local) return backendCustomer;

    // Merge: local intelligence enriches backend record
    return Object.assign({}, backendCustomer, {
      visitCount     : Math.max(local.visitCount,   backendCustomer.total_orders || 0),
      totalSpent     : Math.max(local.totalSpent,   backendCustomer.lifetime_spend || 0),
      avgOrderValue  : local.avgOrderValue || backendCustomer.avg_order_value || 0,
      favoriteItems  : local.favoriteItems.length  ? local.favoriteItems  : (backendCustomer.fav_items || []),
      paymentBehavior: local.paymentBehavior,
      riskFlags      : local.riskFlags,
      customerType   : local.customerType || backendCustomer.type || 'New',
      activityTimeline: local.activityTimeline,
      lastVisitAt    : local.lastVisitAt || backendCustomer.last_visit || null,
      identityKey    : local.identityKey,
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  INIT
  // ═══════════════════════════════════════════════════════════════════════

  function init() {
    _bootstrap();
    _attachEventListeners();

    // Attach counter phone listener if we're on the counter page
    if (document.getElementById('cp-phone') || document.readyState === 'loading') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', _attachCounterPhoneListener);
      } else {
        _attachCounterPhoneListener();
      }
    }

    console.log('[CUSTOMER INTELLIGENCE] ✅ Phase 7H.11 Customer Intelligence Engine initialized.');
  }

  // ── Self-init on script load ──────────────────────────────────────────
  init();

  // ── Public API ────────────────────────────────────────────────────────
  global.CustomerIntelligenceEngine = {
    // Visit / event recording
    recordVisit        : recordVisit,
    recordReprint      : recordReprint,
    recordRefund       : recordRefund,
    recordCancellation : recordCancellation,
    recordPaymentUpdate: recordPaymentUpdate,

    // Lookup (for counter integration)
    lookupByMobile : lookupByMobile,
    lookupByName   : lookupByName,
    lookup         : lookup,

    // Analytics
    getStats        : getStats,
    getAllProfiles   : getAllProfiles,
    search          : search,
    enrichCustomer  : enrichCustomer,

    // Utilities
    normalizeMobile : _normalizeMobile,
    deriveIdentityKey: _deriveIdentityKey,
  };

}(typeof window !== 'undefined' ? window : this));
