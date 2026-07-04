// ══════════════════════════════════════════════════════════════════════════
//  seat-cart-engine.js — Phase 7H.6 Seat-Based Cart System
//  frontend/assets/js/shared/seat-cart-engine.js
//
//  Upgrades the POS cart architecture so table orders become seat-aware.
//
//  Core data structure:
//  {
//    tableId:     "T5",
//    activeSeatId: "seat_1",          // currently selected seat
//    seats: [
//      { seatId: "seat_1", seatName: "Seat 1", items: [ ...CartItem ] },
//      { seatId: "seat_2", seatName: "Seat 2", items: [ ...CartItem ] },
//    ],
//    sharedItems: [ ...CartItem ],    // items not assigned to any specific seat
//  }
//
//  Public API (window.SeatCartEngine):
//    init(tableId, numSeats?)         → void
//    reset()                          → void
//    setActiveTable(tableId)          → void
//    getActiveTable()                 → string|null
//    addSeat(name?)                   → seatObj
//    removeSeat(seatId)               → void
//    setActiveSeat(seatId)            → void   ('shared' = shared section)
//    getActiveSeat()                  → seatObj|null
//    addItemToActiveSeat(cartItem)    → void
//    removeItemFromSeat(seatId, key)  → void
//    changeQtyInSeat(seatId, key, delta) → void
//    getAllSeats()                     → seatObj[]
//    getSharedItems()                 → CartItem[]
//    flattenItems()                   → CartItem[]   (all seats + shared)
//    getSeatedCartSnapshot()          → full seat-cart object
//    isSeatMode()                     → boolean      (true when table + seats)
//    getSeatTotal(seatId)             → number
//    isEnabled()                      → boolean
//
//  Integration points:
//    • Called from counter.js _pushToCart / _pushToCartWithAddons
//      when a table is active and seat mode is enabled.
//    • _renderSummary() reads SeatCartEngine.isSeatMode() and
//      renders seat-grouped view when true.
//    • KOT builder annotates each item with seatId/seatName.
//    • TableSessionManager snapshot includes seats[] via getSeatedCartSnapshot().
//    • 7H.6.7: Migration — flat carts continue working as "no-seat" mode.
//
// ══════════════════════════════════════════════════════════════════════════

'use strict';

var SeatCartEngine = (function () {

  // ── Internal state ─────────────────────────────────────────────────────────
  var _tableId      = null;
  var _seats        = [];          // [{ seatId, seatName, items[] }]
  var _sharedItems  = [];          // items not assigned to a seat
  var _activeSeatId = null;        // 'shared' | seatId
  var _enabled      = false;       // true when seat mode is active
  var _seatCounter  = 0;

  // ── Helpers ────────────────────────────────────────────────────────────────
  function _uid() {
    return 'seat_' + Date.now() + '_' + (++_seatCounter);
  }

  function _findSeat(seatId) {
    return _seats.find(function (s) { return s.seatId === seatId; }) || null;
  }

  function _findItemInSeat(seat, key) {
    return seat.items.find(function (i) { return i.key === key; }) || null;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * init(tableId, numSeats)
   * Activate seat mode for a given table.
   * If numSeats > 0, creates that many default seats.
   */
  function init(tableId, numSeats) {
    _tableId      = tableId || null;
    _seats        = [];
    _sharedItems  = [];
    _activeSeatId = null;
    _seatCounter  = 0;
    _enabled      = !!tableId;

    var count = parseInt(numSeats, 10) || 0;
    for (var i = 0; i < count; i++) {
      _addSeatInternal('Seat ' + (i + 1));
    }

    // Default: first seat active (or 'shared' if no seats)
    if (_seats.length > 0) {
      _activeSeatId = _seats[0].seatId;
    } else {
      _activeSeatId = 'shared';
    }

    console.log('[7H.6] SeatCartEngine init — table:', _tableId, '| seats:', _seats.length);
  }

  /**
   * reset()
   * Fully clear seat cart state (called on clearOrder / table switch).
   */
  function reset() {
    _tableId      = null;
    _seats        = [];
    _sharedItems  = [];
    _activeSeatId = null;
    _enabled      = false;
    _seatCounter  = 0;
    console.log('[7H.6] SeatCartEngine reset');
  }

  /**
   * setActiveTable(tableId)
   * Re-bind engine to a different table without clearing seat structure.
   * Disables seat mode for Takeaway.
   */
  function setActiveTable(tableId) {
    _tableId = tableId || null;
    _enabled = !!_tableId && _tableId !== 'Takeaway';
    console.log('[7H.6] Active table:', _tableId, '| seat mode:', _enabled);
  }

  // ── Seat management ────────────────────────────────────────────────────────

  function _addSeatInternal(name) {
    var seat = {
      seatId:   _uid(),
      seatName: name || ('Seat ' + (_seats.length + 1)),
      items:    [],
    };
    _seats.push(seat);
    return seat;
  }

  /**
   * addSeat(name?)
   * Add a new seat to the current table session.
   */
  function addSeat(name) {
    if (!_enabled) return null;
    var seat = _addSeatInternal(name || ('Seat ' + (_seats.length + 1)));
    console.log('[7H.6] Seat added:', seat.seatName, seat.seatId);
    return seat;
  }

  /**
   * removeSeat(seatId)
   * Remove a seat. Items in that seat are moved to shared.
   */
  function removeSeat(seatId) {
    var seat = _findSeat(seatId);
    if (!seat) return;

    // Move items to shared section
    seat.items.forEach(function (item) {
      _sharedItems.push(Object.assign({}, item, { _seatId: null, _seatName: null }));
    });

    _seats = _seats.filter(function (s) { return s.seatId !== seatId; });

    // If active seat was removed, switch to first remaining or shared
    if (_activeSeatId === seatId) {
      _activeSeatId = _seats.length > 0 ? _seats[0].seatId : 'shared';
    }

    console.log('[7H.6] Seat removed:', seatId, '— items moved to shared');
  }

  /**
   * setActiveSeat(seatId)
   * Set which seat receives the next item tap.
   * Pass 'shared' to direct items to the shared section.
   */
  function setActiveSeat(seatId) {
    if (!_enabled) return;
    _activeSeatId = seatId;
    console.log('[7H.6] Active seat:', seatId);
  }

  /**
   * getActiveSeat()
   * Returns the active seat object, or null if 'shared' or disabled.
   */
  function getActiveSeat() {
    if (!_enabled || _activeSeatId === 'shared') return null;
    return _findSeat(_activeSeatId) || null;
  }

  // ── Item management ────────────────────────────────────────────────────────

  /**
   * addItemToActiveSeat(cartItem)
   * Route a CartItem to the currently active seat or shared section.
   * Handles quantity merging (same key = increment qty).
   */
  function addItemToActiveSeat(cartItem) {
    if (!_enabled) return;

    // Annotate item with seat info
    var seatId   = _activeSeatId;
    var seatName = null;
    var targetList;

    if (seatId === 'shared' || !seatId) {
      seatName   = 'Shared';
      targetList = _sharedItems;
    } else {
      var seat = _findSeat(seatId);
      if (!seat) {
        // Seat doesn't exist — fall back to shared
        seatId   = 'shared';
        seatName = 'Shared';
        targetList = _sharedItems;
      } else {
        seatName   = seat.seatName;
        targetList = seat.items;
      }
    }

    var annotated = Object.assign({}, cartItem, {
      _seatId:   seatId,
      _seatName: seatName,
    });

    // Merge if same key and no modifiers (standard items)
    var existing = targetList.find(function (i) { return i.key === annotated.key; });
    if (existing && !annotated.modifiers?.length && !annotated.selectedAddons?.length) {
      existing.qty++;
      existing.quantity = existing.qty;
      if (existing.pricing) existing.pricing.lineTotal = existing.pricing.effectiveUnitPrice * existing.qty;
      console.log('[7H.6] Item qty++ in', seatName, '—', annotated.name, 'qty:', existing.qty);
    } else {
      targetList.push(annotated);
      console.log('[7H.6] Item added to', seatName, '—', annotated.name);
    }
  }

  /**
   * removeItemFromSeat(seatId, key)
   * Remove an item from a specific seat (or 'shared').
   */
  function removeItemFromSeat(seatId, key) {
    if (seatId === 'shared') {
      _sharedItems = _sharedItems.filter(function (i) { return i.key !== key; });
      return;
    }
    var seat = _findSeat(seatId);
    if (!seat) return;
    seat.items = seat.items.filter(function (i) { return i.key !== key; });
  }

  /**
   * changeQtyInSeat(seatId, key, delta)
   * Increment/decrement qty of an item in a specific seat.
   */
  function changeQtyInSeat(seatId, key, delta) {
    var list = (seatId === 'shared') ? _sharedItems : (_findSeat(seatId) || {}).items;
    if (!list) return;
    var item = list.find(function (i) { return i.key === key; });
    if (!item) return;
    item.qty += delta;
    item.quantity = item.qty;
    if (item.pricing) item.pricing.lineTotal = item.pricing.effectiveUnitPrice * item.qty;
    if (item.qty <= 0) {
      removeItemFromSeat(seatId, key);
    }
  }

  // ── Query API ──────────────────────────────────────────────────────────────

  function getAllSeats() {
    return _seats.slice();
  }

  function getSharedItems() {
    return _sharedItems.slice();
  }

  /**
   * flattenItems()
   * Returns a flat array of all items across all seats + shared.
   * Each item is annotated with _seatId / _seatName.
   * Used for total calculations, KOT, billing, session save.
   */
  function flattenItems() {
    var all = [];
    _seats.forEach(function (seat) {
      seat.items.forEach(function (item) {
        all.push(Object.assign({}, item, { _seatId: seat.seatId, _seatName: seat.seatName }));
      });
    });
    _sharedItems.forEach(function (item) {
      all.push(Object.assign({}, item, { _seatId: 'shared', _seatName: 'Shared' }));
    });
    return all;
  }

  /**
   * getSeatedCartSnapshot()
   * Full seat-cart object — stored in TableSessionManager under session.seatCart.
   */
  function getSeatedCartSnapshot() {
    return {
      tableId:      _tableId,
      activeSeatId: _activeSeatId,
      seats:        _seats.map(function (s) {
        return { seatId: s.seatId, seatName: s.seatName, items: s.items.slice() };
      }),
      sharedItems: _sharedItems.slice(),
    };
  }

  /**
   * restoreFromSnapshot(snapshot)
   * Re-hydrate engine from a saved session snapshot (7H.6.7 migration).
   */
  function restoreFromSnapshot(snapshot) {
    if (!snapshot || !snapshot.seats) return false;
    _tableId      = snapshot.tableId || _tableId;
    _activeSeatId = snapshot.activeSeatId || 'shared';
    _seats        = (snapshot.seats || []).map(function (s) {
      return { seatId: s.seatId, seatName: s.seatName, items: (s.items || []).slice() };
    });
    _sharedItems  = (snapshot.sharedItems || []).slice();
    _enabled      = !!_tableId && _tableId !== 'Takeaway';
    console.log('[7H.6] Restored seat cart snapshot — seats:', _seats.length);
    return true;
  }

  /**
   * isSeatMode()
   * True when seat mode is active AND there is at least one seat configured.
   */
  function isSeatMode() {
    return _enabled && _seats.length > 0;
  }

  function isEnabled() {
    return _enabled;
  }

  function getActiveTable() {
    return _tableId;
  }

  /**
   * getSeatTotal(seatId)
   * Compute item subtotal for a single seat ('shared' for shared section).
   */
  function getSeatTotal(seatId) {
    var list = (seatId === 'shared') ? _sharedItems : (_findSeat(seatId) || {}).items || [];
    return list.reduce(function (s, i) {
      var p = typeof i.finalPrice === 'number' ? i.finalPrice : (i.price || 0);
      return s + p * (i.qty || 1);
    }, 0);
  }

  /**
   * 7H.6.7 — rebuildFromFlatCart(items, tableId)
   * Migration: convert a flat selectedItems[] into a single "Seat 1" seat.
   * Used when loading an existing non-seat session in a table context.
   */
  function rebuildFromFlatCart(items, tableId) {
    init(tableId, 1);  // create Seat 1
    if (!_seats.length) return;
    var seat = _seats[0];
    (items || []).forEach(function (item) {
      seat.items.push(Object.assign({}, item, { _seatId: seat.seatId, _seatName: seat.seatName }));
    });
    console.log('[7H.6.7] Migrated', items.length, 'flat items → Seat 1 for table', tableId);
  }

  // ── Public API ─────────────────────────────────────────────────────────────
  return {
    init:                  init,
    reset:                 reset,
    setActiveTable:        setActiveTable,
    getActiveTable:        getActiveTable,
    addSeat:               addSeat,
    removeSeat:            removeSeat,
    setActiveSeat:         setActiveSeat,
    getActiveSeat:         getActiveSeat,
    addItemToActiveSeat:   addItemToActiveSeat,
    removeItemFromSeat:    removeItemFromSeat,
    changeQtyInSeat:       changeQtyInSeat,
    getAllSeats:            getAllSeats,
    getSharedItems:        getSharedItems,
    flattenItems:          flattenItems,
    getSeatedCartSnapshot: getSeatedCartSnapshot,
    restoreFromSnapshot:   restoreFromSnapshot,
    rebuildFromFlatCart:   rebuildFromFlatCart,
    isSeatMode:            isSeatMode,
    isEnabled:             isEnabled,
    getSeatTotal:          getSeatTotal,
  };
}());

window.SeatCartEngine = SeatCartEngine;
console.log('[7H.6] SeatCartEngine loaded ✓');
