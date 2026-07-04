// ═══════════════════════════════════════════════════════════════════
//  menu.js — NextGenAutomations Menu Management Module
//  Phase 7G.1 — Item Metadata Foundation
//
//  Depends on:
//    item-schema.js  → ItemSchema (load BEFORE this file)
//    shared/auth.js  → getToken(), getUser(), getRole(), clearSession(),
//                       redirectToLogin(), TF_KEYS
//    shared/api.js   → tfGet(), tfPost(), tfPatch(), tfDelete(),
//                       tfApiBase(), tfHandleResponse()
//    shared/theme-helpers.js → theme toggle (optional)
//
//  Exposes (window globals, called from menu.html inline handlers):
//    loadMenuItems()
//    saveMenuItem()
//    deleteMenuItem(id, name)
//    editMenuItem(item)
//    resetMenuForm()
//    togglePriceFields()
//    toggleMenuAvailability(id, setAvailable)
//    openItemMetaPanel(item)   ← 7G.1
//    closeItemMetaPanel()      ← 7G.1
//    saveItemMeta()            ← 7G.1
//    openCategoryManager()     ← Phase 73 (Category Master System)
//    closeCategoryManager()    ← Phase 73
//    renameCategoryPrompt(name)← Phase 73
//    deleteCategoryPrompt(name)← Phase 73
//    renderCategoryList()        ← NEW Phase 74 (Menu Item Manager popup)
//    filterCategoryList(query)   ← NEW Phase 74
//    openMenuItemManager(cat)    ← NEW Phase 74
//    closeMenuItemManager()      ← NEW Phase 74
//    mimSwitchCategory(cat)      ← NEW Phase 74
//    filterMimItems(query)       ← NEW Phase 74
//    mimAddItem()                ← NEW Phase 74
//    mimRefresh()                ← NEW Phase 74
//    filterItemSearch(query)     ← NEW Phase 74.2 (cross-category item search)
//    goToSearchedItem(cat, id)   ← NEW Phase 74.2
// ═══════════════════════════════════════════════════════════════════

'use strict';

// ── Backend URL resolution ─────────────────────────────────────
// Mirrors TF_API_BASE in auth.js / tfApiBase() in api.js.
// Used directly so menu.js works even without api.js loaded.
var BACKEND_URL = (function () {
  if (typeof tfApiBase === 'function') return tfApiBase();
  if (typeof TF_API_BASE !== 'undefined') return TF_API_BASE;
  return (
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1'
  ) ? 'http://localhost:3000' : window.location.origin;
}());

// ── CONFIG placeholder — populated by _loadMenuConfig() ────────
var MENU_CONFIG = {
  menuApi: null,  // legacy Sheet URL; kept for import panel detection only
};

// ── Menu state — isolated, no dashboard globals ─────────────────
var MENU = [];                  // full item list (available + unavailable)
var CATEGORIES = [];            // Phase 73: restaurant's category master list (canonical names)

// ═══════════════════════════════════════════════════════════════
//  AUTH GUARD — redirect to login if not authenticated
// ═══════════════════════════════════════════════════════════════
(function _menuAuthGuard() {
  var token = typeof getToken === 'function' ? getToken() : (
    localStorage.getItem('tf_token') ||
    localStorage.getItem('authToken') ||
    localStorage.getItem('token') || ''
  );
  var user = (function () {
    try { return JSON.parse(localStorage.getItem('tf_user') || 'null'); } catch (e) { return null; }
  }());

  if (!token || !user) {
    if (window.__MENU_SYSTEM_EMBEDDED__) {
      console.warn('[Menu] Not authenticated — running inside Settings, skipping redirect.');
    } else {
      console.warn('[Menu] Not authenticated — redirecting to login.');
      window.location.replace('../login/login.html');
    }
  }
}());

// ═══════════════════════════════════════════════════════════════
//  ITEM NORMALISER HELPERS (mirrors dashboard.js)
// ═══════════════════════════════════════════════════════════════
function _menuName(item)     { return item['item_name'] || item['name'] || ''; }
function _menuCategory(item) { return item['category']  || item['cat'] || ''; }
function _menuType(item)     { return (item['type'] || 'fixed').toLowerCase().trim(); }

function _parsePrice(val) {
  if (val === undefined || val === null) return null;
  var s = String(val).trim();
  if (s === '' || s === '-') return null;
  var n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function _menuFixedPrice(item) {
  return _parsePrice(item['fixed_price']) != null ? _parsePrice(item['fixed_price']) : (_parsePrice(item['price']) != null ? _parsePrice(item['price']) : 0);
}
function _menuHalfPrice(item) {
  return _parsePrice(item['half_price']) != null ? _parsePrice(item['half_price'])
    : _parsePrice(item['halfprice']) != null ? _parsePrice(item['halfprice'])
    : (_parsePrice(item['halfPrice']) != null ? _parsePrice(item['halfPrice']) : 0);
}
function _menuFullPrice(item) {
  return _parsePrice(item['full_price']) != null ? _parsePrice(item['full_price'])
    : _parsePrice(item['fullprice']) != null ? _parsePrice(item['fullprice'])
    : (_parsePrice(item['fullPrice']) != null ? _parsePrice(item['fullPrice']) : 0);
}

function _menuAvailable(item) {
  if (typeof item['available'] === 'boolean') return item['available'];
  var v = String(item['available'] != null ? item['available'] : '').toLowerCase().trim();
  return v !== 'false' && v !== '0' && v !== 'no';
}

function _menuPriceStr(item) {
  var half  = _parsePrice(item['half_price'])  != null ? _parsePrice(item['half_price'])  : (_parsePrice(item['halfprice']) != null ? _parsePrice(item['halfprice']) : _parsePrice(item['halfPrice']));
  var full  = _parsePrice(item['full_price'])  != null ? _parsePrice(item['full_price'])  : (_parsePrice(item['fullprice']) != null ? _parsePrice(item['fullprice']) : _parsePrice(item['fullPrice']));
  var fixed = _parsePrice(item['fixed_price']) != null ? _parsePrice(item['fixed_price']) : _parsePrice(item['price']);

  if (half !== null && full !== null && (half > 0 || full > 0)) return 'H: ₹' + half + ' / F: ₹' + full;
  if (full  !== null && full  > 0) return '₹' + full;
  if (half  !== null && half  > 0) return '₹' + half;
  if (fixed !== null && fixed > 0) return '₹' + fixed;
  return '—';
}

// ═══════════════════════════════════════════════════════════════
//  LOAD MENU ITEMS
//  GET /api/menu?all=1 — returns every item including unavailable
// ═══════════════════════════════════════════════════════════════
async function loadMenuItems() {
  var container = document.getElementById('menu-mgmt-list');
  if (container) {
    container.innerHTML = '<div class="loading"><div class="spinner"></div>Loading menu…</div>';
  }

  try {
    var res = await (typeof tfGet === 'function'
      ? tfGet(BACKEND_URL + '/api/menu?all=1')
      : fetch(BACKEND_URL + '/api/menu?all=1', {
          headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') }
        })
    );

    if (!res.ok) throw new Error('HTTP ' + res.status);
    var data = await res.json();

    MENU = (data.items || []).map(function (item) {
      // ── 7G.1.6: Migrate legacy items into metadata structure ──
      var migrated = (typeof ItemSchema !== 'undefined')
        ? ItemSchema.migrate(item)
        : item;

      // ── 7G.2.6: Auto-migrate half/full legacy items to variant structure ──
      if (typeof ItemSchema !== 'undefined' && ItemSchema.migrateHalfFull) {
        migrated = ItemSchema.migrateHalfFull(migrated);
      }

      return {
        // ── Legacy pricing fields (billing / KOT unchanged) ──────
        _id:         migrated._id        || '',
        item_name:   migrated.name       || '',
        category:    migrated.category   || '',
        type:        migrated.type       || 'fixed',
        fixed_price: migrated.fixed_price != null ? migrated.fixed_price : 0,
        half_price:  migrated.half_price  != null ? migrated.half_price  : 0,
        full_price:  migrated.full_price  != null ? migrated.full_price  : 0,
        available:   migrated.available !== false,

        // ── 7G.2: Variants array (first-class) ───────────────────
        variants:    Array.isArray(migrated.variants) ? migrated.variants : [],

        // ── 7G.3: Modifier groups (first-class) ──────────────────
        modifierGroups: Array.isArray(migrated.modifierGroups) ? migrated.modifierGroups : [],

        // ── 7G.1 Metadata fields ─────────────────────────────────
        meta: {
          id:               migrated.id            || migrated._id || '',
          sku:              migrated.sku            || '',
          shortCode:        migrated.shortCode      || '',
          categoryId:       migrated.categoryId     || '',
          itemType:         migrated.itemType       || 'food',
          tags:             Array.isArray(migrated.tags) ? migrated.tags : [],
          dineInAvailable:  migrated.dineInAvailable  !== false,
          takeawayAvailable:migrated.takeawayAvailable !== false,
          deliveryAvailable:migrated.deliveryAvailable !== false,
          kitchenStation:   migrated.kitchenStation || 'main-kitchen',
          active:           migrated.active         !== false,
          hidden:           !!migrated.hidden,
          featured:         !!migrated.featured,
          recommended:      !!migrated.recommended,
          taxRule:          migrated.taxRule         || 'default',
          createdAt:        migrated.createdAt       || '',
          updatedAt:        migrated.updatedAt       || '',
          _metaVersion:     '7G.1',
        },
      };
    });

    console.log('[Menu] Loaded', MENU.length, 'items from MongoDB.');

    // Expose globally so ComboBuilderUI picker can read items
    window._menuItems = MENU;
    // Fire event so ComboBuilderUI can re-populate picker if already open
    document.dispatchEvent(new CustomEvent('menuItemsLoaded', { detail: { items: MENU } }));

    _renderStats();
    renderCategoryList(); // Phase 74: lightweight category cards on main page
    // Keep the Menu Item Manager popup in sync if it's currently open
    if (_mimActiveCat !== null) _renderMimBody();
    await _loadCategories(); // Phase 73: populate category master dropdown(s)

    // ── 7G.7: Re-render when admin changes rules in Settings ─────────────────
    if (!window.__menu_avail_listener__) {
      window.__menu_avail_listener__ = true;
      window.addEventListener('storage', function(e) {
        if (e.key === 'tf_avail_rules_updated') {
          renderCategoryList();
          if (_mimActiveCat !== null) _renderMimBody();
        }
      });
    }
    _maybeShowImportPanel();

  } catch (err) {
    console.error('[Menu] Load error:', err);
    showToast('⚠ Menu load failed: ' + err.message, 'error');
    if (container) {
      container.innerHTML = '<div class="empty-state"><span class="empty-icon">⚠️</span><h3>Failed to load menu</h3><p>' + err.message + '</p></div>';
    }
  }
}

// ═══════════════════════════════════════════════════════════════
//  RENDER STATS BAR
// ═══════════════════════════════════════════════════════════════
function _renderStats() {
  var total     = MENU.length;
  var available = MENU.filter(function (i) { return _menuAvailable(i); }).length;
  var cats      = new Set(MENU.map(function (i) { return _menuCategory(i) || 'Uncategorised'; })).size;

  var el = document.getElementById('stat-total');
  if (el) el.textContent = total;

  el = document.getElementById('stat-available');
  if (el) el.textContent = available;

  el = document.getElementById('stat-categories');
  if (el) el.textContent = cats;
}

// ─── 7G.7: Availability-rule context helper (still used by panels) ───────────
function _menuAvailCtx() {
  if (typeof AvailabilityEngine !== 'undefined') {
    return AvailabilityEngine.getContext({ orderType: null });
  }
  var now = new Date();
  return {
    time:      String(now.getHours()).padStart(2,'0') + ':' + String(now.getMinutes()).padStart(2,'0'),
    mins:      now.getHours() * 60 + now.getMinutes(),
    day:       now.getDay(),
    orderType: null,
  };
}

// ─── Phase 74 compatibility shim ──────────────────────────────────────────
// Older call sites (after saveVariants / saveModifierGroups / saveItemMeta)
// still call renderMenuList() to refresh the UI after a local MENU state
// update. Under the popup architecture there's no single "menu list" to
// redraw — refresh whichever views are currently visible instead.
function renderMenuList() {
  renderCategoryList(document.getElementById('menu-search-input')?.value || '');
  if (_mimActiveCat !== null) _renderMimBody();
}


//
//  Main page now renders only a category list (cheap regardless
//  of how many items exist). Clicking a category opens a large
//  popup that renders items for that category only. Editing reuses
//  the existing form-drawer (untouched), which opens above the
//  popup via z-index so context is never lost.
// ═══════════════════════════════════════════════════════════════

var _mimActiveCat   = null;   // category currently open in the popup, or null if closed
var _mimSearchQuery = '';     // popup-local search query

// ── Category color helper (consistent per name, shared with rows) ──
var _CAT_COLORS = ['#7C3AED','#10B981','#F59E0B','#3B82F6','#EF4444','#F97316','#8B5CF6','#06B6D4'];
function _catColorFor(cat) {
  var idx = Math.abs((cat || 'x').split('').reduce(function (a, c) { return a + c.charCodeAt(0); }, 0)) % _CAT_COLORS.length;
  return _CAT_COLORS[idx];
}

// ═══════════════════════════════════════════════════════════════
//  RENDER CATEGORY LIST (main page — lightweight, no item rendering)
// ═══════════════════════════════════════════════════════════════
function _mimCategoryCounts() {
  var counts = {};
  MENU.forEach(function (item) {
    var c = _menuCategory(item) || 'Uncategorised';
    counts[c] = (counts[c] || 0) + 1;
  });
  return counts;
}

function renderCategoryList(filterQuery) {
  var container = document.getElementById('menu-mgmt-list');
  if (!container) return;

  var counts = _mimCategoryCounts();
  var cats   = Object.keys(counts).sort();

  // Phase 74.2: Category Search now matches CATEGORY NAMES ONLY.
  // (Item-name matching moved to the dedicated Menu Item Search below.)
  var q = (filterQuery || '').trim().toLowerCase();
  if (q) {
    cats = cats.filter(function (cat) { return cat.toLowerCase().includes(q); });
  }

  if (!cats.length) {
    container.innerHTML = '<div class="empty-state">' +
      '<span class="empty-icon">🔍</span>' +
      '<h3>No categories match' + (q ? ' "' + q + '"' : '') + '</h3>' +
      '<p>Try a different search term.</p>' +
      '</div>';
    return;
  }

  var html = '<div class="cat-list-grid">';
  cats.forEach(function (cat) {
    var color = _catColorFor(cat);
    var safeCat = cat.replace(/'/g, "\\'");
    html += '<button class="cat-list-card" onclick="openMenuItemManager(\'' + safeCat + '\')">' +
      '<div class="cat-list-card-icon" style="background:' + color + '1c;color:' + color + '">🍽️</div>' +
      '<div class="cat-list-card-body">' +
        '<div class="cat-list-card-name">' + cat + '</div>' +
        '<div class="cat-list-card-count">' + counts[cat] + ' item' + (counts[cat] !== 1 ? 's' : '') + '</div>' +
      '</div>' +
      '<span class="cat-list-card-chev">' +
        '<svg viewBox="0 0 16 16" fill="none" width="14" height="14"><path d="M6 3l5 5-5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '</span>' +
    '</button>';
  });
  html += '</div>';

  container.innerHTML = html;
}

// ═══════════════════════════════════════════════════════════════
//  TOP SEARCH BOX (main page) — filters the category list
// ═══════════════════════════════════════════════════════════════
function filterCategoryList(query) {
  renderCategoryList(query);
}

// ═══════════════════════════════════════════════════════════════
//  Phase 74.2 — MENU ITEM SEARCH (searches items across ALL
//  categories, independent of the Category Search above).
//  Results render as a dropdown under the item-search box; clicking
//  a result opens that item's category in the Menu Item Manager
//  popup and highlights the row.
// ═══════════════════════════════════════════════════════════════
function filterItemSearch(query) {
  var box = document.getElementById('menu-item-search-results');
  if (!box) return;

  var q = (query || '').trim().toLowerCase();
  if (!q) { box.innerHTML = ''; box.classList.remove('open'); return; }

  var matches = MENU.filter(function (item) {
    return _menuName(item).toLowerCase().includes(q);
  });

  if (!matches.length) {
    box.innerHTML = '<div class="item-search-empty">No items match "' + _escHtml(query) + '"</div>';
    box.classList.add('open');
    return;
  }

  // Cap results so the dropdown stays scannable; sort by name.
  matches.sort(function (a, b) { return _menuName(a).localeCompare(_menuName(b)); });
  var capped = matches.slice(0, 40);

  box.innerHTML = capped.map(function (item) {
    var name  = _menuName(item);
    var cat   = _menuCategory(item) || 'Uncategorised';
    var price = _menuPriceStr(item);
    var avail = _menuAvailable(item);
    var id    = item._id || '';
    var safeCat = cat.replace(/'/g, "\\'");
    return (
      '<button class="item-search-result" onclick="goToSearchedItem(\'' + safeCat + '\', \'' + id + '\')">' +
        '<div class="item-search-result-main">' +
          '<span class="item-search-result-name">' + _escHtml(name) + '</span>' +
          '<span class="item-search-result-cat">Category: ' + _escHtml(cat) + '</span>' +
        '</div>' +
        '<span class="item-search-result-price">' + price + '</span>' +
        '<span class="item-search-result-status ' + (avail ? 'avail' : 'unavail') + '">' + (avail ? 'Active' : 'Inactive') + '</span>' +
      '</button>'
    );
  }).join('') + (matches.length > capped.length
    ? '<div class="item-search-more">+' + (matches.length - capped.length) + ' more — refine your search</div>'
    : '');

  box.classList.add('open');
}

// ── Clicking a result: open the item's category + highlight it ────
function goToSearchedItem(cat, itemId) {
  var box = document.getElementById('menu-item-search-results');
  if (box) { box.innerHTML = ''; box.classList.remove('open'); }
  var input = document.getElementById('menu-item-search-input');
  if (input) input.value = '';

  openMenuItemManager(cat, itemId);
}

// ═══════════════════════════════════════════════════════════════
//  OPEN / CLOSE MENU ITEM MANAGER POPUP
//  Self-built DOM (same pattern as variant/modifier panels) so this
//  works identically on the standalone Menu page AND embedded inside
//  Settings, where no static mim-* markup exists in the page HTML.
//  highlightId (Phase 74.2, optional): when set, scrolls to and
//  highlights that item's row after the popup body renders.
// ═══════════════════════════════════════════════════════════════
function openMenuItemManager(cat, highlightId) {
  var modal = document.getElementById('mim-modal');
  if (!modal) { _buildMimPopup(); modal = document.getElementById('mim-modal'); }
  if (!modal) return;

  _mimActiveCat   = cat;
  _mimSearchQuery = '';

  var searchEl = document.getElementById('mim-search-input');
  if (searchEl) searchEl.value = '';

  _renderMimTabs();
  _renderMimBody();

  document.getElementById('mim-overlay').classList.add('open');
  modal.classList.add('open');

  if (highlightId) _highlightMimRow(highlightId);
}

// ── Scroll to + flash-highlight a row inside the open popup ───────
function _highlightMimRow(itemId) {
  // _renderMimBody() just ran synchronously, but give the browser a
  // tick to paint before measuring/scrolling.
  setTimeout(function () {
    var row = document.querySelector('.mir-row[data-id="' + itemId + '"]');
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('mir-row-highlight');
    setTimeout(function () { row.classList.remove('mir-row-highlight'); }, 2200);
  }, 50);
}

function _closeAllOverflowMenus() {
  document.querySelectorAll('.nga-more-menu.open').forEach(function (m) {
    m.classList.remove('open');
    m.style.position = '';
    m.style.top = '';
    m.style.left = '';
    m.style.right = '';
    m.style.bottom = '';
  });
}

function closeMenuItemManager() {
  _mimActiveCat = null;
  _closeAllOverflowMenus();
  var overlay = document.getElementById('mim-overlay');
  var modal   = document.getElementById('mim-modal');
  if (overlay) overlay.classList.remove('open');
  if (modal)   modal.classList.remove('open');
  // Main page category counts may have changed while popup was open
  renderCategoryList(document.getElementById('menu-search-input')?.value || '');
}

function mimRefresh() {
  loadMenuItems();
}

function mimAddItem() {
  // Standalone Menu page: reuse the existing Add/Edit drawer (opens above the popup).
  // Embedded inside Settings: that drawer doesn't exist on the page — use the
  // Settings page's own ms-* form instead (scroll to it, same as editing does).
  if (document.getElementById('form-drawer')) {
    resetMenuForm();
    _setCategoryValue('m-category', _mimActiveCat || '');
    document.getElementById('form-drawer').classList.add('form-drawer-open');
    document.getElementById('form-drawer-overlay').classList.add('active');
    var nameEl = document.getElementById('m-name');
    if (nameEl) nameEl.focus();
  } else if (document.getElementById('ms-name')) {
    closeMenuItemManager(); // popup would cover the embedded form
    if (typeof MenuSystemSettings !== 'undefined' && typeof MenuSystemSettings.resetForm === 'function') {
      MenuSystemSettings.resetForm();
    } else if (typeof window.resetMenuForm === 'function') {
      window.resetMenuForm();
    }
    _setCategoryValue('ms-category', _mimActiveCat || '');
    var msForm = document.getElementById('ms-name');
    var msCard = msForm.closest('.ms-form-card') || msForm.closest('.settings-card');
    if (msCard) msCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    msForm.focus();
  }
}

// ── Build the popup DOM once and append to <body> ──────────────────
function _buildMimPopup() {
  if (document.getElementById('mim-modal')) return;

  var html = [
    '<div class="mim-overlay" id="mim-overlay" onclick="closeMenuItemManager()"></div>',
    '<div class="mim-modal" id="mim-modal">',
    '  <div class="mim-header">',
    '    <div class="mim-header-title-block">',
    '      <div class="mim-title" id="mim-title">Category</div>',
    '      <div class="mim-title-count" id="mim-title-count">0 items</div>',
    '    </div>',
    '    <div class="mim-header-search">',
    '      <svg class="mim-search-icon" viewBox="0 0 16 16" fill="none" width="13" height="13"><circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5L13 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    '      <input type="text" id="mim-search-input" class="mim-search-input" placeholder="Search items…" oninput="filterMimItems(this.value)" autocomplete="off">',
    '    </div>',
    '    <div class="mim-header-actions">',
    '      <button class="mim-btn mim-btn-primary" onclick="mimAddItem()">',
    '        <svg viewBox="0 0 12 12" fill="none" width="11" height="11"><path d="M6 2v8M2 6h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    '        Add Item',
    '      </button>',
    '      <button class="mim-btn mim-btn-icon" title="Refresh" onclick="mimRefresh()">',
    '        <svg viewBox="0 0 16 16" fill="none" width="13" height="13"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5V6h-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    '      </button>',
    '      <button class="mim-close-btn" onclick="closeMenuItemManager()">✕</button>',
    '    </div>',
    '  </div>',
    '  <div class="mim-cat-tabs" id="mim-cat-tabs"></div>',
    '  <div class="mim-body" id="mim-body"></div>',
    '</div>',
  ].join('');

  var wrapper = document.createElement('div');
  wrapper.id = 'mim-wrapper';
  wrapper.innerHTML = html;
  document.body.appendChild(wrapper);
}


// ── Category tabs inside the popup (instant switch, no reload) ───
function _renderMimTabs() {
  var wrap = document.getElementById('mim-cat-tabs');
  if (!wrap) return;

  var counts = _mimCategoryCounts();
  var cats   = Object.keys(counts).sort();

  wrap.innerHTML = cats.map(function (cat) {
    var active  = cat === _mimActiveCat ? ' active' : '';
    var safeCat = cat.replace(/'/g, "\\'");
    return '<button class="mim-cat-tab' + active + '" onclick="mimSwitchCategory(\'' + safeCat + '\')">' +
      cat + ' <span style="opacity:.65">(' + counts[cat] + ')</span></button>';
  }).join('');
}

function mimSwitchCategory(cat) {
  _mimActiveCat   = cat;
  _mimSearchQuery = '';
  var searchEl = document.getElementById('mim-search-input');
  if (searchEl) searchEl.value = '';
  _renderMimTabs();
  _renderMimBody();
}

// ── Popup-local instant search ────────────────────────────────────
function filterMimItems(query) {
  _mimSearchQuery = query || '';
  _renderMimBody();
}

// ── Render the item list inside the popup for the active category ──
function _renderMimBody() {
  var body = document.getElementById('mim-body');
  var titleEl  = document.getElementById('mim-title');
  var countEl  = document.getElementById('mim-title-count');
  if (!body || _mimActiveCat === null) return;

  if (titleEl) titleEl.textContent = _mimActiveCat;

  var items = MENU.filter(function (item) {
    return (_menuCategory(item) || 'Uncategorised') === _mimActiveCat;
  });

  var q = _mimSearchQuery.trim().toLowerCase();
  if (q) {
    items = items.filter(function (item) { return _menuName(item).toLowerCase().includes(q); });
  }

  if (countEl) countEl.textContent = items.length + ' item' + (items.length !== 1 ? 's' : '');

  if (!items.length) {
    body.innerHTML = '<div class="mim-empty">' +
      '<span class="mim-empty-icon">🍽️</span>' +
      '<h4>' + (q ? 'No items match "' + _mimSearchQuery + '"' : 'No items found in this category.') + '</h4>' +
      (q ? '' : '<p>Add your first item to get started.</p>') +
      (q ? '' : '<button class="mim-btn mim-btn-primary" onclick="mimAddItem()">+ Add Item</button>') +
    '</div>';
    return;
  }

  body.innerHTML = '<div class="mim-row-list">' + items.map(_buildCompactItemRow).join('') + '</div>';
}

// ═══════════════════════════════════════════════════════════════
//  BUILD COMPACT ITEM ROW (popup) — same data as the old card,
//  laid out as a compact scannable row instead of a large card.
// ═══════════════════════════════════════════════════════════════
function _buildCompactItemRow(item) {
  var name  = _menuName(item);
  var id    = item._id || '';
  var avail = _menuAvailable(item);
  var meta  = item.meta || {};

  // ── 7G.7: Runtime availability-rule block (preserved from card view) ──────
  var ruleBlocked = false;
  var ruleLabel   = '';
  if (typeof AvailabilityEngine !== 'undefined') {
    ruleBlocked = !AvailabilityEngine.isItemAvailable(item, _menuAvailCtx());
    if (ruleBlocked) {
      var blockRules = AvailabilityEngine.getRulesBlockingItem(item, _menuAvailCtx());
      ruleLabel = blockRules.length ? blockRules[0].name : 'Availability Rule';
    }
  }

  var hasVariants  = item.variants && item.variants.length > 0;
  var hasModifiers = item.modifierGroups && item.modifierGroups.length > 0;

  var chips = [];
  if (hasVariants)  chips.push('<span class="mir-chip">' + item.variants.length + ' variant' + (item.variants.length !== 1 ? 's' : '') + '</span>');
  if (hasModifiers) chips.push('<span class="mir-chip">' + item.modifierGroups.length + ' modifier' + (item.modifierGroups.length !== 1 ? ' groups' : ' group') + '</span>');
  if (meta.featured)    chips.push('<span class="mir-chip flag-featured">⭐ Featured</span>');
  if (meta.recommended) chips.push('<span class="mir-chip">👍 Recommended</span>');
  if (meta.hidden)      chips.push('<span class="mir-chip flag-hidden">🙈 Hidden</span>');
  if (ruleBlocked)      chips.push('<span class="mir-chip flag-hidden">🕐 ' + ruleLabel + '</span>');

  var imgSrc = (item.image || item.imageUrl || (meta && meta.imageUrl) || '');
  var thumbInner = imgSrc
    ? '<img src="' + imgSrc + '" alt="' + name + '" loading="lazy" onerror="this.style.display=\'none\'">'
    : '🍽️';

  var safeName = name.replace(/'/g, "\\'");

  return (
    '<div class="mir-row' + (avail ? '' : ' unavailable') + '" data-id="' + id + '">' +
      '<div class="mir-thumb">' + thumbInner + '</div>' +
      '<div class="mir-main">' +
        '<div class="mir-top">' +
          '<span class="mir-name' + (avail ? '' : ' struck') + '">' + name + '</span>' +
          '<span class="mir-price">' + _menuPriceStr(item) + '</span>' +
        '</div>' +
        (chips.length ? '<div class="mir-chips">' + chips.join('') + '</div>' : '') +
      '</div>' +
      '<span class="mir-status ' + (avail ? 'avail' : 'unavail') + '">' + (avail ? 'Active' : 'Inactive') + '</span>' +
      '<div class="mir-actions">' +
        '<button class="mir-action-btn" title="Edit" onclick="editMenuItemById(this.closest(\'.mir-row\').dataset.id)">' +
          '<svg viewBox="0 0 14 14" fill="none" width="13" height="13"><path d="M9.5 2.5l2 2L4.5 11.5H2.5v-2L9.5 2.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>' +
        '</button>' +
        '<button class="mir-action-btn" title="' + (avail ? 'Mark unavailable' : 'Mark available') + '" onclick="toggleMenuAvailability(\'' + id + '\', ' + !avail + ')">' + (avail ? '✓' : '✗') + '</button>' +
        '<div class="mir-overflow-wrap">' +
          '<button class="mir-action-btn nga-more-btn" title="More actions" onclick="ngaToggleMore(this)">⋮</button>' +
          '<div class="nga-more-menu">' +
            '<button class="nga-more-item" onclick="openVariantPanel(\'' + id + '\')">Variants</button>' +
            '<button class="nga-more-item" onclick="openModifierGroupPanel(\'' + id + '\')">Modifiers</button>' +
            '<button class="nga-more-item" onclick="(function(){var iid=\'' + id + '\',iname=\'' + safeName + '\';window.AddonLibraryUI?AddonLibraryUI.openLinkPanel(iid,iname):alert(\'Create addons first in Addon Library below\')})()">Addons</button>' +
            '<button class="nga-more-item" onclick="openItemMetaPanel(\'' + id + '\')">Meta</button>' +
            '<button class="nga-more-item" onclick="(function(){var iid=\'' + id + '\',iname=\'' + safeName + '\';window.ComboBuilderUI?ComboBuilderUI.openItemComboPanel(iid,iname):alert(\'Combo Meals section neeche dekho\')})()">Combo</button>' +
            '<button class="nga-more-item danger" onclick="deleteMenuItem(\'' + id + '\', \'' + safeName + '\')">Delete</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>'
  );
}

// ── Keep popup row list + category counts fresh after edits ────────
// deleteMenuItem / toggleMenuAvailability / saveMenuItem already call
// loadMenuItems(), which re-renders the category list and (if the
// popup is open) the popup body via the hook in loadMenuItems() above.
// If the active category's item count drops to zero, switch its tab
// state gracefully rather than leaving a stale popup open.
(function _mimAutoCloseEmptyCatPatch() {
  var _origLoad = loadMenuItems;
  // no-op wrapper kept intentionally simple: handled inline in
  // loadMenuItems() via _renderMimBody(); nothing further needed here.
}());



// ═══════════════════════════════════════════════════════════════
//  PRICE FIELD TOGGLE (pricing type select)
// ═══════════════════════════════════════════════════════════════
function togglePriceFields() {
  var type = document.getElementById('m-type').value;
  document.getElementById('price-fixed').style.display    = type === 'fixed'     ? '' : 'none';
  document.getElementById('price-halfull').style.display  = type === 'half-full' ? '' : 'none';
}

// ═══════════════════════════════════════════════════════════════
//  EDIT MENU ITEM (populates form)
// ═══════════════════════════════════════════════════════════════
function editMenuItemById(id) {
  var item = (MENU || []).find(function(i) { return (i._id || '') === id; });
  if (!item) { console.warn('[editMenuItemById] item not found:', id); return; }
  editMenuItem(item);
}

function editMenuItem(item) {
  if (typeof item === 'string') item = JSON.parse(item);

  // Always populate the hidden bridge fields
  var _s = function(id, val) { var el = document.getElementById(id); if (el) el.value = val != null ? val : ''; };
  _s('menu-edit-id', item._id         || '');
  _s('m-name',       item.name        || item.item_name || '');
  _setCategoryValue('m-category', item.category || ''); // Phase 73: sync dropdown UI, not just hidden value
  _s('m-type',       item.type        || 'fixed');
  _s('m-price',      item.fixed_price || '');
  _s('m-halfprice',  item.half_price  || '');
  _s('m-fullprice',  item.full_price  || '');
  var titleBridge = document.getElementById('menu-form-title');
  if (titleBridge) titleBridge.textContent = '✏️ Edit Menu Item';

  if (typeof togglePriceFields === 'function') togglePriceFields();

  // Settings page: populate ms-* form directly and scroll to it
  var msForm = document.getElementById('ms-edit-id');
  if (msForm) {
    _s('ms-edit-id',   item._id         || '');
    _s('ms-name',      item.name        || item.item_name || '');
    _setCategoryValue('ms-category', item.category || ''); // Phase 73
    _s('ms-type',      item.type        || 'fixed');
    _s('ms-price',     item.fixed_price || '');
    _s('ms-halfprice', item.half_price  || '');
    _s('ms-fullprice', item.full_price  || '');
    var msTitle = document.getElementById('ms-form-title');
    if (msTitle) msTitle.textContent = '✏️ Edit Menu Item';
    if (typeof MenuSystemSettings !== 'undefined' && typeof MenuSystemSettings.togglePriceFields === 'function') {
      MenuSystemSettings.togglePriceFields();
    }
    if (typeof closeMenuItemManager === 'function') closeMenuItemManager(); // Phase 74: popup would cover the form
    var msFormCard = msForm.closest('.ms-form-card') || msForm.closest('.settings-card');
    if (msFormCard) msFormCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    var msNameEl = document.getElementById('ms-name');
    if (msNameEl) msNameEl.focus();
    return; // settings page handled, done
  }

  // Counter/menu page: open the form drawer
  var drawer  = document.getElementById('form-drawer');
  var overlay = document.getElementById('form-drawer-overlay');
  if (drawer)  drawer.classList.add('form-drawer-open');
  if (overlay) overlay.classList.add('active');
  var msNameEl2 = document.getElementById('m-name');
  if (msNameEl2) msNameEl2.focus();
}

// ═══════════════════════════════════════════════════════════════
//  RESET FORM
// ═══════════════════════════════════════════════════════════════
function resetMenuForm() {
  document.getElementById('menu-edit-id').value  = '';
  document.getElementById('m-name').value        = '';
  _setCategoryValue('m-category', ''); // Phase 73: clear both search box + hidden value
  document.getElementById('m-type').value        = 'fixed';
  document.getElementById('m-price').value       = '';
  document.getElementById('m-halfprice').value   = '';
  document.getElementById('m-fullprice').value   = '';
  document.getElementById('menu-form-title').textContent = '➕ Add Menu Item';
  togglePriceFields();
}

// ═══════════════════════════════════════════════════════════════
//  SAVE MENU ITEM (POST or PATCH)
// ═══════════════════════════════════════════════════════════════
async function saveMenuItem() {
  var name = (document.getElementById('m-name')?.value || '').trim();
  if (!name) { showToast('⚠ Enter item name', 'error'); return; }

  var editId = (document.getElementById('menu-edit-id')?.value || '').trim();
  var isEdit = !!editId;
  var type   = document.getElementById('m-type')?.value || 'fixed';

  var categoryInput = (document.getElementById('m-category-search')?.value
    || document.getElementById('m-category')?.value
    || '').trim() || 'Uncategorised';

  var payload = {
    name,
    category:    categoryInput, // Phase 73: server resolves/normalizes via the Category master
    type,
    fixed_price: type === 'fixed'     ? Number(document.getElementById('m-price')?.value     || 0) : 0,
    half_price:  type === 'half-full' ? Number(document.getElementById('m-halfprice')?.value || 0) : 0,
    full_price:  type === 'half-full' ? Number(document.getElementById('m-fullprice')?.value || 0) : 0,
  };

  if (type === 'fixed' && payload.fixed_price <= 0) {
    showToast('⚠ Enter a valid price', 'error'); return;
  }
  if (type === 'half-full' && payload.half_price <= 0 && payload.full_price <= 0) {
    showToast('⚠ Enter at least one price (Half or Full)', 'error'); return;
  }

  var btn = document.querySelector('[onclick="saveMenuItem()"]');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }

  try {
    var url    = isEdit ? BACKEND_URL + '/api/menu/' + editId : BACKEND_URL + '/api/menu';
    var method = isEdit ? 'PATCH' : 'POST';

    var res = await fetch(url, {
      method,
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify(payload),
    });

    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast(isEdit ? '✓ Item updated' : '✓ Item added to menu', 'success');
    resetMenuForm();
    await loadMenuItems();

  } catch (err) {
    console.error('[saveMenuItem] Error:', err);
    showToast('⚠ ' + err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💾 Save Item'; }
  }
}

// ═══════════════════════════════════════════════════════════════
//  CUSTOM CONFIRM MODAL (replaces native confirm() to avoid
//  Electron renderer focus-lock bug — native confirm()/alert()
//  freezes the renderer and on close the inputs can get "stuck"
//  and stop accepting clicks/typing until app restart)
// ═══════════════════════════════════════════════════════════════
function _ngaConfirm(message, okLabel) {
  return new Promise(function (resolve) {
    var existing = document.getElementById('nga-confirm-modal');
    if (existing) existing.remove();

    var wrap = document.createElement('div');
    wrap.id = 'nga-confirm-modal';
    wrap.innerHTML =
      '<div class="nga-confirm-overlay"></div>' +
      '<div class="nga-confirm-box">' +
        '<div class="nga-confirm-msg"></div>' +
        '<div class="nga-confirm-actions">' +
          '<button class="nga-confirm-cancel">Cancel</button>' +
          '<button class="nga-confirm-ok danger">' + (okLabel || 'Delete') + '</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    wrap.querySelector('.nga-confirm-msg').textContent = message;

    function cleanup(result) { wrap.remove(); resolve(result); }
    wrap.querySelector('.nga-confirm-overlay').onclick = function () { cleanup(false); };
    wrap.querySelector('.nga-confirm-cancel').onclick  = function () { cleanup(false); };
    wrap.querySelector('.nga-confirm-ok').onclick       = function () { cleanup(true); };
  });
}
(function _injectNgaConfirmStyles() {
  if (document.getElementById('nga-confirm-styles')) return;
  var s = document.createElement('style');
  s.id = 'nga-confirm-styles';
  s.textContent = [
    '#nga-confirm-modal{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;}',
    '#nga-confirm-modal .nga-confirm-overlay{position:absolute;inset:0;background:rgba(15,23,42,0.55);}',
    '#nga-confirm-modal .nga-confirm-box{position:relative;background:#fff;border-radius:14px;padding:22px 24px;width:340px;box-shadow:0 12px 40px rgba(0,0,0,0.25);}',
    '#nga-confirm-modal .nga-confirm-msg{font-size:14.5px;color:#1e293b;line-height:1.5;white-space:pre-line;margin-bottom:18px;}',
    '#nga-confirm-modal .nga-confirm-actions{display:flex;justify-content:flex-end;gap:10px;}',
    '#nga-confirm-modal .nga-confirm-actions button{padding:8px 16px;border-radius:8px;font-size:13.5px;font-weight:600;cursor:pointer;border:1px solid #e2e8f0;background:#f8fafc;color:#334155;}',
    '#nga-confirm-modal .nga-confirm-ok.danger{background:#ef4444;color:#fff;border-color:#ef4444;}',
  ].join('');
  document.head.appendChild(s);
}());

// ═══════════════════════════════════════════════════════════════
//  DELETE MENU ITEM
// ═══════════════════════════════════════════════════════════════
async function deleteMenuItem(id, name) {
  if (!id) { showToast('⚠ Cannot delete — item has no ID', 'error'); return; }
  var ok = await _ngaConfirm('Delete "' + name + '" from the menu?\nThis cannot be undone.');
  if (!ok) return;

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/' + id, {
      method:  'DELETE',
      headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') },
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast('✓ Item deleted', 'success');
    await loadMenuItems();

  } catch (err) {
    console.error('[deleteMenuItem] Error:', err);
    showToast('⚠ Delete failed: ' + err.message, 'error');
  }
}

// ═══════════════════════════════════════════════════════════════
//  TOGGLE AVAILABILITY
// ═══════════════════════════════════════════════════════════════
async function toggleMenuAvailability(id, setAvailable) {
  if (!id) { showToast('⚠ Cannot update — item has no ID', 'error'); return; }

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/' + id + '/availability', {
      method:  'PATCH',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify({ available: setAvailable }),
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast(setAvailable ? '✅ Item marked available' : '❌ Item marked unavailable', 'success');
    await loadMenuItems();

  } catch (err) {
    console.error('[toggleMenuAvailability] Error:', err);
    showToast('⚠ ' + err.message, 'error');
  }
}

// ═══════════════════════════════════════════════════════════════
//  IMPORT FROM SHEET (one-time migration helper)
// ═══════════════════════════════════════════════════════════════
async function importMenuFromSheet() {
  var _ok = await _ngaConfirm('Import all items from your Google Sheet into MongoDB?\nDuplicate names will be skipped.', 'Import');
  if (!_ok) return;

  var btn = document.querySelector('#sheet-import-panel button');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Importing…'; }

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/import-from-sheet', {
      method:  'POST',
      headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') },
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast('✓ ' + data.message, 'success');
    await loadMenuItems();

    var panel = document.getElementById('sheet-import-panel');
    if (panel) panel.style.display = 'none';

  } catch (err) {
    showToast('⚠ Import failed: ' + err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇️ Import from Sheet (one-time)'; }
  }
}

// ═══════════════════════════════════════════════════════════════
//  CATEGORY MASTER SYSTEM (Phase 73)
//  Replaces the old free-text + datalist category field with a
//  restaurant-scoped, reusable, searchable category dropdown backed
//  by GET/POST/PATCH/DELETE /api/categories. Staff select an existing
//  category instead of retyping it, and typo-duplicates ("Main Course"
//  vs "MAIN COURSE" vs "Main  Course") are normalized server-side so
//  they always resolve to the same category.
// ═══════════════════════════════════════════════════════════════

var _catDropdowns = {}; // baseId -> { searchEl, hiddenEl, panelEl }

// ── Fetch the restaurant's category list from the server ────────
async function _loadCategories() {
  try {
    var res = await fetch(BACKEND_URL + '/api/categories', {
      headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var data = await res.json();
    CATEGORIES = (data.categories || []).map(function (c) { return c.name; });
  } catch (err) {
    console.warn('[Menu] Category master load failed, deriving from loaded items instead:', err.message);
    // Fallback so the dropdown still has something useful if the
    // /api/categories call fails for any reason (offline, old server).
    var seen = [];
    MENU.forEach(function (item) {
      var c = _menuCategory(item);
      if (c && seen.indexOf(c) === -1) seen.push(c);
    });
    CATEGORIES = seen;
  }
  CATEGORIES.sort(function (a, b) { return a.localeCompare(b); });

  // Initialize any dropdown instance present on this page that hasn't
  // been wired up yet (menu page uses 'm-category'; the Settings page
  // mirror uses 'ms-category' — both are safe to call unconditionally).
  _initCategoryDropdown('m-category');
  _initCategoryDropdown('ms-category');
}

// ── Wire a hidden input + visible search box + panel into a live
//    searchable dropdown. Safe to call multiple times (no-ops after
//    the first successful init, and no-ops if the markup isn't on
//    the current page).
function _initCategoryDropdown(baseId) {
  if (_catDropdowns[baseId]) return; // already initialized
  var searchEl = document.getElementById(baseId + '-search');
  var hiddenEl = document.getElementById(baseId);
  var panelEl  = document.getElementById(baseId + '-panel');
  if (!searchEl || !hiddenEl || !panelEl) return; // markup not on this page

  _catDropdowns[baseId] = { searchEl: searchEl, hiddenEl: hiddenEl, panelEl: panelEl };

  searchEl.addEventListener('focus', function () { _renderCatPanel(baseId); });
  searchEl.addEventListener('input', function () { _renderCatPanel(baseId); });
  searchEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      var q = searchEl.value.trim();
      if (!q) return;
      var exact = CATEGORIES.filter(function (c) { return c.toLowerCase() === q.toLowerCase(); })[0];
      if (exact) _selectCategory(baseId, exact);
      else _createCategory(baseId, q);
    } else if (e.key === 'Escape') {
      panelEl.classList.remove('open');
    }
  });
  document.addEventListener('click', function (e) {
    if (e.target !== searchEl && !panelEl.contains(e.target)) panelEl.classList.remove('open');
  });
}

// ── Render the dropdown panel: existing categories filtered by the
//    search text, instant — no debounce needed at typical list sizes —
//    plus a "+ Create New Category" row when the typed text has no
//    exact match.
function _renderCatPanel(baseId) {
  var dd = _catDropdowns[baseId];
  if (!dd) return;
  var typed = dd.searchEl.value.trim();
  var q = typed.toLowerCase();
  var matches = !q ? CATEGORIES.slice() : CATEGORIES.filter(function (c) { return c.toLowerCase().indexOf(q) !== -1; });

  var html = '';
  if (matches.length === 0) {
    html += '<div class="cat-dd-empty">No matching categories</div>';
  } else {
    matches.forEach(function (c) {
      var safe = c.replace(/'/g, "\\'");
      html += '<div class="cat-dd-option" onclick="_selectCategory(\'' + baseId + '\',\'' + safe + '\')">' + c + '</div>';
    });
  }

  var exactMatch = q && CATEGORIES.some(function (c) { return c.toLowerCase() === q; });
  if (typed && !exactMatch) {
    var safeTyped = typed.replace(/'/g, "\\'");
    html += '<div class="cat-dd-create" onclick="_createCategory(\'' + baseId + '\',\'' + safeTyped + '\')">+ Create New Category &ldquo;' + typed + '&rdquo;</div>';
  }

  dd.panelEl.innerHTML = html;
  dd.panelEl.classList.add('open');
}

// ── User picked an existing category from the panel ──────────────
function _selectCategory(baseId, name) {
  var dd = _catDropdowns[baseId];
  if (!dd) return;
  dd.searchEl.value = name;
  dd.hiddenEl.value = name;
  dd.panelEl.classList.remove('open');
  _syncCategoryDropdowns(baseId, name);
}

// ── Set a dropdown's value programmatically (used by editMenuItem /
//    resetMenuForm) without opening the panel.
function _setCategoryValue(baseId, name) {
  var dd = _catDropdowns[baseId];
  if (dd) {
    dd.searchEl.value = name || '';
    dd.hiddenEl.value = name || '';
    return;
  }
  // Dropdown not initialized yet on this page — set the raw inputs
  // directly so the value still ends up in the right place.
  var search = document.getElementById(baseId + '-search');
  var hidden = document.getElementById(baseId);
  if (search) search.value = name || '';
  if (hidden) hidden.value = name || '';
}

// ── Mirror a freshly-selected/created category across every
//    dropdown instance on the page (menu page form + Settings page
//    mirror form), so they never disagree.
function _syncCategoryDropdowns(exceptBaseId, name) {
  Object.keys(_catDropdowns).forEach(function (id) {
    var dd = _catDropdowns[id];
    dd.searchEl.value = name;
    dd.hiddenEl.value = name;
  });
}

// ── Create a brand-new category (or silently reuse an existing one
//    the server normalizes the typed text down to) and select it.
async function _createCategory(baseId, rawName) {
  var name = (rawName || '').trim();
  if (!name) return;

  try {
    var res = await fetch(BACKEND_URL + '/api/categories', {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify({ name: name }),
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    var canonicalName = data.category.name;
    if (CATEGORIES.indexOf(canonicalName) === -1) {
      CATEGORIES.push(canonicalName);
      CATEGORIES.sort(function (a, b) { return a.localeCompare(b); });
    }
    _selectCategory(baseId, canonicalName);
    showToast(data.reused ? ('Using existing category "' + canonicalName + '"') : ('✓ Category "' + canonicalName + '" created'), 'success');
  } catch (err) {
    console.error('[_createCategory] Error:', err);
    showToast('⚠ ' + err.message, 'error');
  }
}

// ═══════════════════════════════════════════════════════════════
//  CATEGORY MANAGER MODAL (Phase 73) — rename / delete categories
// ═══════════════════════════════════════════════════════════════
function openCategoryManager() {
  var overlay = document.getElementById('cat-mgr-overlay');
  var modal   = document.getElementById('cat-mgr-modal');
  if (!overlay || !modal) return;
  overlay.classList.add('active');
  modal.classList.add('open');
  _renderCategoryManager();
}

function closeCategoryManager() {
  var overlay = document.getElementById('cat-mgr-overlay');
  var modal   = document.getElementById('cat-mgr-modal');
  if (overlay) overlay.classList.remove('active');
  if (modal)   modal.classList.remove('open');
}

function _renderCategoryManager() {
  var body = document.getElementById('cat-mgr-body');
  if (!body) return;

  if (CATEGORIES.length === 0) {
    body.innerHTML = '<div class="cat-mgr-empty">No categories yet. Add a menu item to create your first one.</div>';
    return;
  }

  // Count items per category from the currently loaded menu (used
  // for the delete-confirmation message and to show usage counts).
  var counts = {};
  MENU.forEach(function (item) {
    var c = _menuCategory(item) || 'Uncategorised';
    counts[c] = (counts[c] || 0) + 1;
  });

  var html = '';
  CATEGORIES.slice().sort(function (a, b) { return a.localeCompare(b); }).forEach(function (cat) {
    var n = counts[cat] || 0;
    var safe = cat.replace(/'/g, "\\'");
    html +=
      '<div class="cat-mgr-row">' +
        '<span class="cat-mgr-name">' + cat + '</span>' +
        '<span class="cat-mgr-count">' + n + ' item' + (n === 1 ? '' : 's') + '</span>' +
        '<button class="cat-mgr-action rename" onclick="renameCategoryPrompt(\'' + safe + '\')">Rename</button>' +
        '<button class="cat-mgr-action delete" onclick="deleteCategoryPrompt(\'' + safe + '\')">Delete</button>' +
      '</div>';
  });
  body.innerHTML = html;
}

async function renameCategoryPrompt(oldName) {
  var newName = window.prompt('Rename category "' + oldName + '" to:', oldName);
  if (newName == null) return; // cancelled
  newName = newName.trim();
  if (!newName || newName === oldName) return;

  try {
    var category = await _findCategoryDoc(oldName);
    if (!category) throw new Error('Category not found — try reopening the manager.');

    var res = await fetch(BACKEND_URL + '/api/categories/' + category._id, {
      method: 'PATCH',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify({ name: newName }),
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast('✓ Renamed "' + oldName + '" → "' + data.category.name + '" (' + data.itemsUpdated + ' item(s) updated)', 'success');
    await loadMenuItems(); // refreshes MENU, CATEGORIES, pills, dropdowns
    _renderCategoryManager();
  } catch (err) {
    console.error('[renameCategoryPrompt] Error:', err);
    showToast('⚠ ' + err.message, 'error');
  }
}

async function deleteCategoryPrompt(name) {
  var inUse = MENU.filter(function (item) { return (_menuCategory(item) || 'Uncategorised') === name; }).length;
  var msg = inUse > 0
    ? ('"' + name + '" is used by ' + inUse + ' menu item(s) and cannot be deleted until they\'re moved or removed.')
    : ('Delete category "' + name + '"? This cannot be undone.');
  var ok = await _ngaConfirm(msg, inUse > 0 ? 'OK' : 'Delete');
  if (!ok || inUse > 0) return;

  try {
    var category = await _findCategoryDoc(name);
    if (!category) throw new Error('Category not found — try reopening the manager.');

    var res = await fetch(BACKEND_URL + '/api/categories/' + category._id, {
      method:  'DELETE',
      headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') },
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);

    showToast('✓ Category deleted', 'success');
    await _loadCategories();
    _renderCategoryManager();
  } catch (err) {
    console.error('[deleteCategoryPrompt] Error:', err);
    showToast('⚠ ' + err.message, 'error');
  }
}

// Looks up the Category document (with its _id) for a given display
// name — needed because the manager UI only carries the name string.
async function _findCategoryDoc(name) {
  var res = await fetch(BACKEND_URL + '/api/categories', {
    headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  var data = await res.json();
  return (data.categories || []).filter(function (c) { return c.name === name; })[0] || null;
}

// ═══════════════════════════════════════════════════════════════
//  SHOW/HIDE IMPORT PANEL
// ═══════════════════════════════════════════════════════════════
function _maybeShowImportPanel() {
  var panel = document.getElementById('sheet-import-panel');
  if (panel) panel.style.display = MENU_CONFIG.menuApi ? 'block' : 'none';
}

// ═══════════════════════════════════════════════════════════════
//  LOAD CONFIG (for import panel detection only)
// ═══════════════════════════════════════════════════════════════
async function _loadMenuConfig() {
  try {
    var res = await fetch(BACKEND_URL + '/api/settings', {
      headers: { 'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || '') },
    });
    if (!res.ok) return;
    var data = await res.json();
    MENU_CONFIG.menuApi = data.menuApi || null;
  } catch (e) {
    // Non-critical — import panel stays hidden
  }
}

// ═══════════════════════════════════════════════════════════════
//  LOGOUT
// ═══════════════════════════════════════════════════════════════
function menuLogout() {
  if (typeof clearSession === 'function') clearSession();
  else {
    localStorage.removeItem('tf_token');
    localStorage.removeItem('tf_user');
    localStorage.removeItem('role');
  }
  window.location.replace('../login/login.html');
}

// ═══════════════════════════════════════════════════════════════
//  TOAST NOTIFICATION
// ═══════════════════════════════════════════════════════════════
var _toastTimer = null;

function showToast(msg, type) {
  var el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className   = 'toast ' + (type || '') + ' show';
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(function () { el.classList.remove('show'); }, 3000);
}

// ═══════════════════════════════════════════════════════════════
//  THEME TOGGLE (mirrors dashboard)
// ═══════════════════════════════════════════════════════════════
(function _initTheme() {
  // If theme-helpers.js loaded, it handles this; otherwise apply saved pref
  var saved = localStorage.getItem('tf_theme');
  if (saved === 'dark') document.body.classList.add('dark');

  document.addEventListener('DOMContentLoaded', function () {
    var btn  = document.getElementById('themeToggle');
    var icon = document.getElementById('themeIcon');
    if (!btn) return;

    function _applyTheme(dark) {
      document.body.classList.toggle('dark', dark);
      localStorage.setItem('tf_theme', dark ? 'dark' : 'light');
      if (icon) icon.textContent = dark ? '☀️' : '🌙';
    }

    // Init icon
    if (icon) icon.textContent = document.body.classList.contains('dark') ? '☀️' : '🌙';

    btn.addEventListener('click', function () {
      _applyTheme(!document.body.classList.contains('dark'));
    });
  });
}());

// ═══════════════════════════════════════════════════════════════
//  DOM READY — kick off data load (standalone mode only)
//  When embedded in Settings, MenuSystemSettings.onEnter() handles init.
// ═══════════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', function () {
  if (window.__MENU_SYSTEM_EMBEDDED__) return; // Settings handles init
  _loadMenuConfig().then(function () {
    loadMenuItems();
  });
});

// ═══════════════════════════════════════════════════════════════
//  ITEM METADATA PANEL — Phase 7G.1
//  Opens a slide-in panel to view/edit all metadata fields.
//  Does NOT touch pricing or billing fields.
// ═══════════════════════════════════════════════════════════════

function openItemMetaPanel(itemId) {
  var item = MENU.find(function (i) { return (i._id || '') === itemId; });
  if (!item) { showToast('⚠ Item not found', 'error'); return; }

  var meta = item.meta || {};
  var panel = document.getElementById('item-meta-panel');
  if (!panel) { _buildMetaPanel(); panel = document.getElementById('item-meta-panel'); }
  if (!panel) return;

  // ── Populate form ──────────────────────────────────────────────
  _mpVal('mp-item-id',       item._id || '');
  _mpVal('mp-name-display',  _menuName(item));
  _mpVal('mp-sku',           meta.sku           || '');
  _mpVal('mp-short-code',    meta.shortCode     || '');
  _mpVal('mp-item-type',     meta.itemType      || 'food');
  _mpVal('mp-station',       meta.kitchenStation || 'main-kitchen');
  _mpVal('mp-tax-rule',      meta.taxRule       || 'default');
  _mpCheck('mp-dine-in',     meta.dineInAvailable    !== false);
  _mpCheck('mp-takeaway',    meta.takeawayAvailable  !== false);
  _mpCheck('mp-delivery',    meta.deliveryAvailable  !== false);
  _mpCheck('mp-active',      meta.active             !== false);
  _mpCheck('mp-hidden',      !!meta.hidden);
  _mpCheck('mp-featured',    !!meta.featured);
  _mpCheck('mp-recommended', !!meta.recommended);

  // Tags (checkbox group)
  var tagPresets = (typeof ItemSchema !== 'undefined') ? ItemSchema.TAG_PRESETS : [];
  var tagsWrap = document.getElementById('mp-tags-wrap');
  if (tagsWrap) {
    tagsWrap.innerHTML = tagPresets.map(function (t) {
      var checked = (meta.tags || []).includes(t) ? ' checked' : '';
      return '<label class="meta-tag-toggle"><input type="checkbox" value="' + t + '"' + checked + '><span>' + t + '</span></label>';
    }).join('');
  }

  // Timestamps
  var tsEl = document.getElementById('mp-timestamps');
  if (tsEl) {
    tsEl.textContent = 'Created: ' + _fmtDate(meta.createdAt) + '  ·  Updated: ' + _fmtDate(meta.updatedAt);
  }

  panel.classList.add('open');
  document.body.classList.add('meta-panel-open');
}

function closeItemMetaPanel() {
  var panel = document.getElementById('item-meta-panel');
  if (panel) panel.classList.remove('open');
  document.body.classList.remove('meta-panel-open');
}

async function saveItemMeta() {
  var id = _mpGet('mp-item-id');
  if (!id) { showToast('⚠ No item selected', 'error'); return; }

  var tags = [];
  document.querySelectorAll('#mp-tags-wrap input[type=checkbox]:checked').forEach(function (cb) {
    tags.push(cb.value);
  });

  var metaPayload = {
    sku:               _mpGet('mp-sku').trim(),
    shortCode:         _mpGet('mp-short-code').trim().toUpperCase(),
    itemType:          _mpGet('mp-item-type'),
    kitchenStation:    _mpGet('mp-station'),
    taxRule:           _mpGet('mp-tax-rule'),
    tags:              tags,
    dineInAvailable:   _mpChecked('mp-dine-in'),
    takeawayAvailable: _mpChecked('mp-takeaway'),
    deliveryAvailable: _mpChecked('mp-delivery'),
    active:            _mpChecked('mp-active'),
    hidden:            _mpChecked('mp-hidden'),
    featured:          _mpChecked('mp-featured'),
    recommended:       _mpChecked('mp-recommended'),
    updatedAt:         new Date().toISOString(),
    _metaVersion:      '7G.1',
  };

  var btn = document.getElementById('mp-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/' + id + '/metadata', {
      method:  'PATCH',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify(metaPayload),
    });

    // Non-critical: backend may not have /metadata endpoint yet.
    // Gracefully continue and update local MENU state regardless.
    if (res.ok) {
      showToast('✓ Metadata saved', 'success');
    } else {
      // Persist locally only, show advisory
      showToast('⚠ Backend /metadata endpoint not ready — saved locally only', 'error');
    }
  } catch (err) {
    showToast('⚠ Metadata patch failed — saved locally only', 'error');
  }

  // ── Always update local MENU state ──────────────────────────
  var localItem = MENU.find(function (i) { return (i._id || '') === id; });
  if (localItem) {
    localItem.meta = Object.assign(localItem.meta || {}, metaPayload);
  }
  renderMenuList();
  closeItemMetaPanel();

  if (btn) { btn.disabled = false; btn.textContent = '💾 Save Metadata'; }
}

// ── Meta panel DOM builder ────────────────────────────────────────
function _buildMetaPanel() {
  if (document.getElementById('item-meta-panel')) return;

  var stations = (typeof ItemSchema !== 'undefined') ? ItemSchema.KITCHEN_STATIONS : ['main-kitchen'];
  var types    = (typeof ItemSchema !== 'undefined') ? ItemSchema.ITEM_TYPES       : ['food', 'beverage', 'dessert'];
  var taxRules = (typeof ItemSchema !== 'undefined') ? ItemSchema.TAX_RULES        : ['default', 'exempt'];

  var stationOpts = stations.map(function (s) { return '<option value="' + s + '">' + s + '</option>'; }).join('');
  var typeOpts    = types.map(function (t)    { return '<option value="' + t + '">' + t + '</option>'; }).join('');
  var taxOpts     = taxRules.map(function (r) { return '<option value="' + r + '">' + r + '</option>'; }).join('');

  var html = [
    '<div class="meta-panel-overlay" onclick="closeItemMetaPanel()"></div>',
    '<aside class="meta-panel-drawer">',
    '  <div class="meta-panel-header">',
    '    <div class="meta-panel-title">🏷️ Item Metadata</div>',
    '    <div class="meta-panel-name" id="mp-name-display"></div>',
    '    <button class="meta-panel-close" onclick="closeItemMetaPanel()">✕</button>',
    '  </div>',
    '  <input type="hidden" id="mp-item-id" />',
    '  <div class="meta-panel-body">',

    // ── 7G.1.1 Core Identity
    '    <div class="mp-section-label">Core Identity</div>',
    '    <div class="mp-row">',
    '      <div class="mp-field"><label class="mp-label">SKU</label><input class="mp-input" id="mp-sku" placeholder="e.g. PIZZA_PP_042" /></div>',
    '      <div class="mp-field"><label class="mp-label">Short Code</label><input class="mp-input" id="mp-short-code" maxlength="5" placeholder="e.g. PP" /></div>',
    '    </div>',
    '    <div class="mp-row">',
    '      <div class="mp-field"><label class="mp-label">Item Type</label><select class="mp-select" id="mp-item-type">' + typeOpts + '</select></div>',
    '      <div class="mp-field"><label class="mp-label">Tax Rule</label><select class="mp-select" id="mp-tax-rule">' + taxOpts + '</select></div>',
    '    </div>',

    // ── 7G.1.4 Kitchen Station
    '    <div class="mp-section-label">Kitchen Routing</div>',
    '    <div class="mp-field"><label class="mp-label">Kitchen Station</label><select class="mp-select" id="mp-station">' + stationOpts + '</select></div>',

    // ── 7G.1.2 Availability
    '    <div class="mp-section-label">Availability</div>',
    '    <div class="mp-toggles-row">',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-dine-in" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Dine-in</span></label>',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-takeaway" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Takeaway</span></label>',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-delivery" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Delivery</span></label>',
    '    </div>',

    // ── 7G.1.5 Operational Flags
    '    <div class="mp-section-label">Operational Flags</div>',
    '    <div class="mp-toggles-row">',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-active" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Active</span></label>',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-hidden" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Hidden</span></label>',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-featured" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Featured</span></label>',
    '      <label class="mp-toggle"><input type="checkbox" id="mp-recommended" /><span class="mp-toggle-track"><span class="mp-toggle-thumb"></span></span><span>Recommended</span></label>',
    '    </div>',

    // ── 7G.1.3 Tags
    '    <div class="mp-section-label">Tags</div>',
    '    <div class="mp-tags-grid" id="mp-tags-wrap"></div>',

    // ── Timestamps
    '    <div class="mp-timestamps" id="mp-timestamps"></div>',
    '  </div>',
    '  <div class="meta-panel-footer">',
    '    <button class="mp-cancel-btn" onclick="closeItemMetaPanel()">✕ Cancel</button>',
    '    <button class="mp-save-btn" id="mp-save-btn" onclick="saveItemMeta()">💾 Save Metadata</button>',
    '  </div>',
    '</aside>',
  ].join('');

  var wrapper = document.createElement('div');
  wrapper.id = 'item-meta-panel';
  wrapper.className = 'meta-panel-wrapper';
  wrapper.innerHTML = html;
  document.body.appendChild(wrapper);
}

// ── Meta panel DOM helpers ────────────────────────────────────────
function _mpVal(id, val)      { var el = document.getElementById(id); if (el) el.value   = val != null ? val : ''; }
function _mpGet(id)           { var el = document.getElementById(id); return el ? el.value : ''; }
function _mpCheck(id, bool)   { var el = document.getElementById(id); if (el) el.checked = !!bool; }
function _mpChecked(id)       { var el = document.getElementById(id); return el ? el.checked : false; }
function _fmtDate(iso)        { if (!iso) return '—'; try { return new Date(iso).toLocaleDateString(); } catch(e) { return iso; } }

// ── Expose globals for HTML onclick handlers ──────────────────

window.loadMenuItems          = loadMenuItems;
window.saveMenuItem           = saveMenuItem;
window.deleteMenuItem         = deleteMenuItem;
window.editMenuItemById       = editMenuItemById;
window.editMenuItem           = editMenuItem;
window.resetMenuForm          = resetMenuForm;
window.togglePriceFields      = togglePriceFields;
window.toggleMenuAvailability = toggleMenuAvailability;
window.filterMenuList         = filterCategoryList; // Phase 74: legacy alias — MenuSystemSettings.filterList() calls this

/* ── OVERFLOW MENU ───────────────────────────────────────────────
   Called by the "···" more button on each item card.
   Toggles the dropdown, closes any other open ones first.
   ───────────────────────────────────────────────────────────── */
function ngaToggleMore(btn) {
  var menu = btn.parentElement.querySelector('.nga-more-menu');
  if (!menu) return;
  var isOpen = menu.classList.contains('open');

  _closeAllOverflowMenus();
  if (isOpen) return;

  // Phase 74: rows inside the Menu Item Manager popup live inside a scrollable
  // container (.mim-body). A position:absolute dropdown gets clipped by that
  // container's overflow, so anchor it with position:fixed to the button's
  // actual screen position instead — same fix professional dropdown menus use
  // inside scroll containers/modals.
  if (btn.closest('.mim-body')) {
    var rect = btn.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.left = '';
    menu.style.bottom = '';
    menu.style.top = (rect.top - 6) + 'px';
    menu.style.right = (window.innerWidth - rect.right) + 'px';
    menu.classList.add('open');
    // Re-measure now that it's visible — flip below the button if it would
    // open above the viewport top.
    var menuRect = menu.getBoundingClientRect();
    if (menuRect.top < 8) {
      menu.style.top = (rect.bottom + 6) + 'px';
    } else {
      menu.style.top = (rect.top - menuRect.height - 6) + 'px';
    }
  } else {
    menu.classList.add('open');
  }
}
window.ngaToggleMore = ngaToggleMore;

// Close overflow menus on outside click
document.addEventListener('click', function (e) {
  if (!e.target.closest('.nga-overflow-wrap') && !e.target.closest('.mir-overflow-wrap')) {
    _closeAllOverflowMenus();
  }
});

// Phase 74.2: close the item-search results dropdown on outside click / Escape
document.addEventListener('click', function (e) {
  if (e.target.closest('#menu-item-search-wrap')) return;
  var box = document.getElementById('menu-item-search-results');
  if (box) { box.innerHTML = ''; box.classList.remove('open'); }
});
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape') return;
  var box = document.getElementById('menu-item-search-results');
  if (box && box.classList.contains('open')) { box.innerHTML = ''; box.classList.remove('open'); }
});
window.importMenuFromSheet    = importMenuFromSheet;
window.renderMenuList         = renderMenuList;
window.showToast              = showToast;
window.menuLogout             = menuLogout;

// ── Phase 74: Menu Item Manager popup exports ──────────────────
window.renderCategoryList     = renderCategoryList;
window.filterCategoryList     = filterCategoryList;
window.openMenuItemManager    = openMenuItemManager;
window.closeMenuItemManager   = closeMenuItemManager;
window.mimSwitchCategory      = mimSwitchCategory;
window.filterMimItems         = filterMimItems;
window.mimAddItem             = mimAddItem;
window.mimRefresh             = mimRefresh;
window.filterItemSearch       = filterItemSearch; // Phase 74.2
window.goToSearchedItem       = goToSearchedItem;  // Phase 74.2

// Phase 73 — Category Master System
window._loadCategories         = _loadCategories;
window._selectCategory         = _selectCategory;
window._createCategory         = _createCategory;
window.openCategoryManager     = openCategoryManager;
window.closeCategoryManager    = closeCategoryManager;
window.renameCategoryPrompt    = renameCategoryPrompt;
window.deleteCategoryPrompt    = deleteCategoryPrompt;
// ── Phase 7G.1 ──────────────────────────────────────────────────
window.openItemMetaPanel      = openItemMetaPanel;
window.closeItemMetaPanel     = closeItemMetaPanel;
window.saveItemMeta           = saveItemMeta;
// ── Phase 7G.2 ──────────────────────────────────────────────────
window.openVariantPanel       = openVariantPanel;
window.closeVariantPanel      = closeVariantPanel;
window.addVariantRow          = addVariantRow;
window.removeVariantRow       = removeVariantRow;
window.saveVariants           = saveVariants;
// ── Phase 7G.3 ──────────────────────────────────────────────────
window.openModifierGroupPanel = openModifierGroupPanel;
window.closeModifierGroupPanel= closeModifierGroupPanel;
window.addModifierGroupRow    = addModifierGroupRow;
window.removeModifierGroupRow = removeModifierGroupRow;
window.saveModifierGroups     = saveModifierGroups;
window.openModifierPopup      = openModifierPopup;
window.closeModifierPopup     = closeModifierPopup;

// ═══════════════════════════════════════════════════════════════
//  VARIANT PANEL — Phase 7G.2.3
//  Slide-in panel to add / edit / delete / reorder variants.
//  Each variant has: name, shortCode, price, active.
// ═══════════════════════════════════════════════════════════════

function openVariantPanel(itemId) {
  var item = MENU.find(function (i) { return (i._id || '') === itemId; });
  if (!item) { showToast('⚠ Item not found', 'error'); return; }

  var panel = document.getElementById('variant-panel');
  if (!panel) { _buildVariantPanel(); panel = document.getElementById('variant-panel'); }
  if (!panel) return;

  // Store working itemId
  document.getElementById('vp-item-id').value  = itemId;
  document.getElementById('vp-item-name').textContent = _menuName(item);

  // Render existing variants
  _renderVariantRows(item.variants || []);

  panel.classList.add('open');
  document.body.classList.add('variant-panel-open');
}

function closeVariantPanel() {
  var panel = document.getElementById('variant-panel');
  if (panel) panel.classList.remove('open');
  document.body.classList.remove('variant-panel-open');
}

function _renderVariantRows(variants) {
  var tbody = document.getElementById('vp-variant-rows');
  if (!tbody) return;
  tbody.innerHTML = variants.map(function (v, idx) {
    return _buildVariantRow(v, idx);
  }).join('');
}

function _buildVariantRow(v, idx) {
  var active = v.active !== false ? 'checked' : '';
  return '<div class="vp-variant-row" data-idx="' + idx + '">' +
    '<input class="vp-input vp-name"      placeholder="Name (e.g. Small)"     value="' + _escVp(v.name      || '') + '" />' +
    '<input class="vp-input vp-shortcode" placeholder="Code (e.g. S)"  maxlength="5" value="' + _escVp(v.shortCode || '') + '" />' +
    '<input class="vp-input vp-price"     placeholder="₹ Price" type="number" min="0" value="' + (v.price || '') + '" />' +
    '<label class="vp-active-toggle" title="Active"><input type="checkbox" ' + active + ' /><span>On</span></label>' +
    '<button class="vp-remove-btn" onclick="removeVariantRow(this)" title="Remove variant">✕</button>' +
  '</div>';
}

function _escVp(str) {
  return String(str).replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function addVariantRow() {
  var container = document.getElementById('vp-variant-rows');
  if (!container) return;
  var newVariant = (typeof ItemSchema !== 'undefined' && ItemSchema.createVariant)
    ? ItemSchema.createVariant({})
    : { id: 'v_' + Date.now(), name: '', shortCode: '', price: 0, active: true };
  var div = document.createElement('div');
  div.innerHTML = _buildVariantRow(newVariant, container.children.length);
  container.appendChild(div.firstChild);
  // Focus new name input
  var inputs = container.querySelectorAll('.vp-variant-row:last-child .vp-name');
  if (inputs.length) inputs[0].focus();
}

function removeVariantRow(btn) {
  var row = btn.closest('.vp-variant-row');
  if (row) row.remove();
}

function _collectVariantRows() {
  var rows = document.querySelectorAll('#vp-variant-rows .vp-variant-row');
  var variants = [];
  rows.forEach(function (row, idx) {
    var name      = (row.querySelector('.vp-name')      || {}).value || '';
    var shortCode = (row.querySelector('.vp-shortcode') || {}).value || '';
    var price     = parseFloat((row.querySelector('.vp-price') || {}).value) || 0;
    var active    = !!(row.querySelector('input[type=checkbox]') || {}).checked;
    if (!name.trim()) return; // skip blank rows
    var v = (typeof ItemSchema !== 'undefined' && ItemSchema.createVariant)
      ? ItemSchema.createVariant({ name: name.trim(), shortCode: shortCode.trim().toUpperCase(), price: price, active: active })
      : { id: 'v_' + idx, name: name.trim(), shortCode: shortCode.trim().toUpperCase(), price: price, active: active };
    variants.push(v);
  });
  return variants;
}

async function saveVariants() {
  var id = (document.getElementById('vp-item-id') || {}).value || '';
  if (!id) { showToast('⚠ No item selected', 'error'); return; }

  var variants = _collectVariantRows();
  var btn = document.getElementById('vp-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/' + id + '/variants', {
      method:  'PATCH',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify({ variants: variants }),
    });

    if (res.ok) {
      showToast('✓ Variants saved', 'success');
    } else {
      // Backend endpoint may not exist yet — save locally
      showToast('⚠ Backend /variants endpoint not ready — saved locally', 'error');
    }
  } catch (err) {
    showToast('⚠ Variants patch failed — saved locally', 'error');
  }

  // Always update local MENU state for immediate UI reflection
  var localItem = MENU.find(function (i) { return (i._id || '') === id; });
  if (localItem) {
    localItem.variants = variants;
  }
  renderMenuList();
  closeVariantPanel();

  if (btn) { btn.disabled = false; btn.textContent = '💾 Save Variants'; }
}

function _buildVariantPanel() {
  if (document.getElementById('variant-panel')) return;

  var html = [
    '<div class="vp-overlay" onclick="closeVariantPanel()"></div>',
    '<aside class="vp-drawer">',
    '  <div class="vp-header">',
    '    <div class="vp-title">🔀 Item Variants</div>',
    '    <div class="vp-item-name" id="vp-item-name"></div>',
    '    <button class="vp-close-btn" onclick="closeVariantPanel()">✕</button>',
    '  </div>',
    '  <input type="hidden" id="vp-item-id" />',
    '  <div class="vp-body">',
    '    <p class="vp-desc">Each variant is an independent pricing option (e.g. Small, Medium, Large). Blank rows are ignored.</p>',
    '    <div class="vp-cols-header">',
    '      <span>Name</span><span>Code</span><span>Price (₹)</span><span>On</span><span></span>',
    '    </div>',
    '    <div id="vp-variant-rows"></div>',
    '    <button class="vp-add-btn" onclick="addVariantRow()">＋ Add Variant</button>',
    '  </div>',
    '  <div class="vp-footer">',
    '    <button class="vp-cancel-btn" onclick="closeVariantPanel()">✕ Cancel</button>',
    '    <button class="vp-save-btn" id="vp-save-btn" onclick="saveVariants()">💾 Save Variants</button>',
    '  </div>',
    '</aside>',
  ].join('');

  var wrapper = document.createElement('div');
  wrapper.id = 'variant-panel';
  wrapper.className = 'vp-wrapper';
  wrapper.innerHTML = html;
  document.body.appendChild(wrapper);
}
// ═══════════════════════════════════════════════════════════════
//  PHASE 7G.3 — MODIFIER SYSTEM
// ═══════════════════════════════════════════════════════════════

// ── Reusable modifier library (in-memory registry for this session) ─
// In production this would come from /api/modifiers — seeded here for UX.
var MODIFIER_LIBRARY = [];

// ── 7G.3.2 Modifier Group Panel (Menu Management side) ─────────
// Slide-in drawer to assign modifier groups to a menu item.
// Each group contains reusable modifiers with name/type/price.

function openModifierGroupPanel(itemId) {
  var item = MENU.find(function (i) { return (i._id || '') === itemId; });
  if (!item) { showToast('⚠ Item not found', 'error'); return; }

  var panel = document.getElementById('modifier-group-panel');
  if (!panel) { _buildModifierGroupPanel(); panel = document.getElementById('modifier-group-panel'); }
  if (!panel) return;

  document.getElementById('mgp-item-id').value = itemId;
  document.getElementById('mgp-item-name').textContent = _menuName(item);

  _renderModifierGroupRows(item.modifierGroups || []);

  panel.classList.add('open');
  document.body.classList.add('mgp-open');
}

function closeModifierGroupPanel() {
  var panel = document.getElementById('modifier-group-panel');
  if (panel) panel.classList.remove('open');
  document.body.classList.remove('mgp-open');
}

function _renderModifierGroupRows(groups) {
  var container = document.getElementById('mgp-groups');
  if (!container) return;
  container.innerHTML = groups.length
    ? groups.map(_buildGroupCard).join('')
    : '<div class="mgp-empty">No modifier groups yet. Add one below.</div>';
}

function _buildGroupCard(g, idx) {
  var selType  = g.selectionType || 'multiple';
  var required = g.required ? 'checked' : '';
  var mods = Array.isArray(g.modifiers) ? g.modifiers : [];
  return '<div class="mgp-group-card" data-idx="' + idx + '">' +
    '<div class="mgp-group-header">' +
      '<input class="mgp-group-name vp-input" placeholder="Group name (e.g. Pizza Customization)" value="' + _escVp(g.name || '') + '" />' +
      '<select class="mgp-sel-type vp-input" title="Selection type">' +
        '<option value="multiple"' + (selType === 'multiple' ? ' selected' : '') + '>Multi-select</option>' +
        '<option value="single"'  + (selType === 'single'   ? ' selected' : '') + '>Single-select</option>' +
      '</select>' +
      '<label class="mgp-required-toggle" title="Required selection"><input type="checkbox" class="mgp-required-chk" ' + required + '><span>Required</span></label>' +
      '<button class="vp-remove-btn mgp-remove-group-btn" onclick="removeModifierGroupRow(this)" title="Remove group">✕</button>' +
    '</div>' +
    '<div class="mgp-min-max-row">' +
      '<label class="mgp-mm-label">Min select <input type="number" class="mgp-min vp-input" min="0" value="' + (g.minSelect || 0) + '" placeholder="0" /></label>' +
      '<label class="mgp-mm-label">Max select <input type="number" class="mgp-max vp-input" min="0" value="' + (g.maxSelect != null ? g.maxSelect : '') + '" placeholder="unlimited" /></label>' +
    '</div>' +
    '<div class="mgp-modifiers-list">' +
      mods.map(function (m, mi) { return _buildModifierRow(m, mi); }).join('') +
    '</div>' +
    '<button class="mgp-add-mod-btn" onclick="addModifierToGroup(this)">＋ Add modifier</button>' +
  '</div>';
}

function _buildModifierRow(m, idx) {
  var typeOpts = (typeof ItemSchema !== 'undefined' ? ItemSchema.MODIFIER_TYPES : ['addon','removal','preference','cooking-instruction'])
    .map(function (t) {
      return '<option value="' + t + '"' + (m.type === t ? ' selected' : '') + '>' + t + '</option>';
    }).join('');
  return '<div class="mgp-modifier-row" data-midx="' + idx + '">' +
    '<input class="mgp-mod-name vp-input" placeholder="e.g. Extra Cheese" value="' + _escVp(m.name || '') + '" />' +
    '<select class="mgp-mod-type vp-input">' + typeOpts + '</select>' +
    '<input class="mgp-mod-price vp-input" type="number" min="0" placeholder="₹ Price" value="' + (m.price || '') + '" />' +
    '<label class="vp-active-toggle" title="Active"><input type="checkbox" ' + (m.active !== false ? 'checked' : '') + '><span>On</span></label>' +
    '<button class="vp-remove-btn" onclick="removeModifierRow(this)" title="Remove">✕</button>' +
  '</div>';
}

function addModifierGroupRow() {
  var container = document.getElementById('mgp-groups');
  if (!container) return;
  var g = (typeof ItemSchema !== 'undefined' && ItemSchema.createModifierGroup)
    ? ItemSchema.createModifierGroup({})
    : { id: 'modgrp_' + Date.now(), name: '', selectionType: 'multiple', required: false, minSelect: 0, maxSelect: null, modifiers: [], active: true };
  var div = document.createElement('div');
  div.innerHTML = _buildGroupCard(g, container.querySelectorAll('.mgp-group-card').length);
  container.appendChild(div.firstChild);
  var nameInput = container.querySelector('.mgp-group-card:last-child .mgp-group-name');
  if (nameInput) nameInput.focus();
}

function removeModifierGroupRow(btn) {
  var card = btn.closest('.mgp-group-card');
  if (card) card.remove();
}

function addModifierToGroup(btn) {
  var card = btn.closest('.mgp-group-card');
  if (!card) return;
  var list = card.querySelector('.mgp-modifiers-list');
  if (!list) return;
  var m = (typeof ItemSchema !== 'undefined' && ItemSchema.createModifier)
    ? ItemSchema.createModifier({})
    : { id: 'modifier_' + Date.now(), name: '', type: 'addon', price: 0, active: true };
  var div = document.createElement('div');
  div.innerHTML = _buildModifierRow(m, list.querySelectorAll('.mgp-modifier-row').length);
  list.appendChild(div.firstChild);
  var nameInput = list.querySelector('.mgp-modifier-row:last-child .mgp-mod-name');
  if (nameInput) nameInput.focus();
}

function removeModifierRow(btn) {
  var row = btn.closest('.mgp-modifier-row');
  if (row) row.remove();
}

function _collectModifierGroups() {
  var cards = document.querySelectorAll('#mgp-groups .mgp-group-card');
  var groups = [];
  cards.forEach(function (card) {
    var name      = (card.querySelector('.mgp-group-name')  || {}).value || '';
    var selType   = (card.querySelector('.mgp-sel-type')    || {}).value || 'multiple';
    var required  = !!(card.querySelector('.mgp-required-chk') || {}).checked;
    var minSelect = parseInt((card.querySelector('.mgp-min') || {}).value) || 0;
    var maxRaw    = (card.querySelector('.mgp-max') || {}).value;
    var maxSelect = maxRaw !== '' && maxRaw != null ? parseInt(maxRaw) || null : null;

    // Collect modifiers in this group
    var modRows = card.querySelectorAll('.mgp-modifier-row');
    var modifiers = [];
    modRows.forEach(function (row) {
      var mname  = (row.querySelector('.mgp-mod-name')  || {}).value || '';
      if (!mname.trim()) return;
      var mtype  = (row.querySelector('.mgp-mod-type')  || {}).value || 'addon';
      var mprice = parseFloat((row.querySelector('.mgp-mod-price') || {}).value) || 0;
      var mactive= !!(row.querySelector('input[type=checkbox]') || {}).checked;
      var mod = (typeof ItemSchema !== 'undefined' && ItemSchema.createModifier)
        ? ItemSchema.createModifier({ name: mname.trim(), type: mtype, price: mprice, active: mactive })
        : { id: 'modifier_' + Date.now(), name: mname.trim(), type: mtype, price: mprice, active: mactive };
      modifiers.push(mod);
    });

    if (!name.trim() && modifiers.length === 0) return; // skip blank groups
    var grp = (typeof ItemSchema !== 'undefined' && ItemSchema.createModifierGroup)
      ? ItemSchema.createModifierGroup({ name: name.trim(), selectionType: selType, required: required, minSelect: minSelect, maxSelect: maxSelect, modifiers: modifiers })
      : { id: 'modgrp_' + Date.now(), name: name.trim(), selectionType: selType, required: required, minSelect: minSelect, maxSelect: maxSelect, modifiers: modifiers, active: true };
    groups.push(grp);
  });
  return groups;
}

async function saveModifierGroups() {
  var id = (document.getElementById('mgp-item-id') || {}).value || '';
  if (!id) { showToast('⚠ No item selected', 'error'); return; }

  var groups = _collectModifierGroups();
  var btn = document.getElementById('mgp-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Saving…'; }

  try {
    var res = await fetch(BACKEND_URL + '/api/menu/' + id + '/modifiers', {
      method:  'PATCH',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + (typeof getToken === 'function' ? getToken() : localStorage.getItem('tf_token') || ''),
      },
      body: JSON.stringify({ modifierGroups: groups }),
    });
    if (res.ok) {
      showToast('✓ Modifier groups saved', 'success');
    } else {
      showToast('⚠ Backend /modifiers endpoint not ready — saved locally', 'error');
    }
  } catch (err) {
    showToast('⚠ Modifier patch failed — saved locally', 'error');
  }

  // Always update local MENU state
  var localItem = MENU.find(function (i) { return (i._id || '') === id; });
  if (localItem) localItem.modifierGroups = groups;
  renderMenuList();
  closeModifierGroupPanel();
  if (btn) { btn.disabled = false; btn.textContent = '💾 Save Modifiers'; }
}

// ── 7G.3.5 — Counter Modifier Popup ────────────────────────────
// Lightweight popup used by counter.js (or called directly in preview).
// Exposes a clean interface: openModifierPopup(item, onConfirm)
// onConfirm receives: { item, selectedModifiers, modifierTotal }

var _modifierPopupCallback = null;
var _modifierPopupItem     = null;

function openModifierPopup(item, onConfirm) {
  _modifierPopupItem     = item;
  _modifierPopupCallback = onConfirm || null;

  var popup = document.getElementById('modifier-popup');
  if (!popup) { _buildModifierPopup(); popup = document.getElementById('modifier-popup'); }
  if (!popup) return;

  var groups = (item && Array.isArray(item.modifierGroups)) ? item.modifierGroups.filter(function (g) { return g.active !== false; }) : [];

  document.getElementById('mop-item-name').textContent = (item && item.item_name) || (item && item.name) || '';
  var body = document.getElementById('mop-body');
  if (!body) return;

  if (!groups.length) {
    body.innerHTML = '<div class="mop-no-modifiers">No modifiers available for this item.</div>';
  } else {
    body.innerHTML = groups.map(function (g) { return _buildModifierGroupSection(g); }).join('');
  }

  _updateModifierPopupTotal();
  popup.classList.add('open');
  document.body.classList.add('mop-open');
}

function closeModifierPopup() {
  var popup = document.getElementById('modifier-popup');
  if (popup) popup.classList.remove('open');
  document.body.classList.remove('mop-open');
  _modifierPopupItem     = null;
  _modifierPopupCallback = null;
}

function _buildModifierGroupSection(g) {
  var mods = Array.isArray(g.modifiers) ? g.modifiers.filter(function (m) { return m.active !== false; }) : [];
  var subtitle = g.selectionType === 'single' ? 'Choose one' : 'Choose any';
  if (g.required) subtitle += ' (Required)';
  if (g.minSelect > 0) subtitle += ' · Min ' + g.minSelect;
  if (g.maxSelect) subtitle += ' · Max ' + g.maxSelect;

  var items = mods.map(function (m) {
    var priceStr = m.price > 0 ? ' +₹' + m.price : 'Free';
    var inputType = g.selectionType === 'single' ? 'radio' : 'checkbox';
    var inputName = 'mod_grp_' + (g.id || g.name || '').replace(/\W/g, '_');
    return '<label class="mop-modifier-option">' +
      '<input type="' + inputType + '" name="' + inputName + '" data-price="' + (m.price || 0) + '" data-name="' + _escVp(m.name) + '" onchange="_updateModifierPopupTotal()" />' +
      '<span class="mop-mod-name">' + _escHtml(m.name) + '</span>' +
      '<span class="mop-mod-price ' + (m.price > 0 ? 'paid' : 'free') + '">' + priceStr + '</span>' +
    '</label>';
  }).join('');

  return '<div class="mop-group">' +
    '<div class="mop-group-title">' + _escHtml(g.name) + '</div>' +
    '<div class="mop-group-subtitle">' + subtitle + '</div>' +
    '<div class="mop-modifier-options">' + items + '</div>' +
  '</div>';
}

function _updateModifierPopupTotal() {
  var inputs = document.querySelectorAll('#mop-body input:checked');
  var total = 0;
  inputs.forEach(function (inp) {
    total += parseFloat(inp.dataset.price || 0) || 0;
  });
  var el = document.getElementById('mop-total');
  if (el) el.textContent = total > 0 ? '+₹' + total + ' modifiers' : 'No paid modifiers';
}

function _confirmModifierPopup() {
  var inputs = document.querySelectorAll('#mop-body input:checked');
  var selected = [];
  inputs.forEach(function (inp) {
    selected.push({ name: inp.dataset.name || '', price: parseFloat(inp.dataset.price || 0) || 0 });
  });
  var total = selected.reduce(function (s, m) { return s + m.price; }, 0);

  if (_modifierPopupCallback) {
    _modifierPopupCallback({ item: _modifierPopupItem, selectedModifiers: selected, modifierTotal: total });
  }
  closeModifierPopup();
}

function _escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Build Modifier Group Panel DOM ──────────────────────────────
function _buildModifierGroupPanel() {
  if (document.getElementById('modifier-group-panel')) return;

  var html = [
    '<div class="mgp-overlay" onclick="closeModifierGroupPanel()"></div>',
    '<aside class="mgp-drawer">',
    '  <div class="mgp-header">',
    '    <div class="mgp-title">🧩 Modifier Groups</div>',
    '    <div class="mgp-item-name" id="mgp-item-name"></div>',
    '    <button class="vp-close-btn" onclick="closeModifierGroupPanel()">✕</button>',
    '  </div>',
    '  <input type="hidden" id="mgp-item-id" />',
    '  <div class="mgp-body">',
    '    <p class="vp-desc">',
    '      Modifier groups let customers customize this item (e.g. Extra Cheese, Thin Crust, Less Sugar).',
    '      Each group can be single-select or multi-select, with optional pricing per modifier.',
    '    </p>',
    '    <div id="mgp-groups"></div>',
    '    <button class="vp-add-btn" style="margin-top:12px" onclick="addModifierGroupRow()">＋ Add Modifier Group</button>',
    '  </div>',
    '  <div class="mgp-footer">',
    '    <button class="vp-cancel-btn" onclick="closeModifierGroupPanel()">✕ Cancel</button>',
    '    <button class="vp-save-btn" id="mgp-save-btn" onclick="saveModifierGroups()">💾 Save Modifiers</button>',
    '  </div>',
    '</aside>',
  ].join('');

  var wrapper = document.createElement('div');
  wrapper.id = 'modifier-group-panel';
  wrapper.className = 'mgp-wrapper';
  wrapper.innerHTML = html;
  document.body.appendChild(wrapper);
}

// ── Build Modifier Counter Popup DOM ────────────────────────────
function _buildModifierPopup() {
  if (document.getElementById('modifier-popup')) return;

  var html = [
    '<div class="mop-overlay" onclick="closeModifierPopup()"></div>',
    '<div class="mop-dialog">',
    '  <div class="mop-header">',
    '    <div class="mop-title">🧩 Customize Item</div>',
    '    <div class="mop-item-name" id="mop-item-name"></div>',
    '    <button class="vp-close-btn" onclick="closeModifierPopup()">✕</button>',
    '  </div>',
    '  <div class="mop-body" id="mop-body"></div>',
    '  <div class="mop-footer">',
    '    <div class="mop-total" id="mop-total">No paid modifiers</div>',
    '    <button class="vp-cancel-btn" onclick="closeModifierPopup()">Cancel</button>',
    '    <button class="vp-save-btn" onclick="_confirmModifierPopup()">✓ Add to Order</button>',
    '  </div>',
    '</div>',
  ].join('');

  var wrapper = document.createElement('div');
  wrapper.id = 'modifier-popup';
  wrapper.className = 'mop-wrapper';
  wrapper.innerHTML = html;
  document.body.appendChild(wrapper);
}

// ── 7G.3.7 — Cart modifier display helper ──────────────────────
// Returns a formatted string for KOT / bill display.
// Usage: modifierCartLine(selectedModifiers)
function modifierCartLine(selectedModifiers) {
  if (!Array.isArray(selectedModifiers) || !selectedModifiers.length) return '';
  return selectedModifiers.map(function (m) {
    return ' + ' + m.name + (m.price > 0 ? ' (₹' + m.price + ')' : '');
  }).join('\n');
}
window.modifierCartLine = modifierCartLine;
window._confirmModifierPopup = _confirmModifierPopup;
window._updateModifierPopupTotal = _updateModifierPopupTotal;
window.addModifierToGroup = addModifierToGroup;
window.removeModifierRow = removeModifierRow;
// ─── 7G.7: Inject availability styles ────────────────────────────────────────
(function _injectMenuAvailStyles() {
  if (document.getElementById('menu-avail-styles')) return;
  var s = document.createElement('style');
  s.id = 'menu-avail-styles';
  s.textContent = [
    '.menu-item-card.rule-blocked{',
    '  border-color:rgba(14,165,233,0.25)!important;',
    '  background:rgba(14,165,233,0.03)!important;',
    '  opacity:.7;',
    '}',
    '.menu-item-card.rule-blocked .menu-item-card-name{',
    '  color:#64748b;',
    '}',
    '.avail-rule-badge{',
    '  display:inline-flex;align-items:center;gap:5px;',
    '  padding:3px 10px;border-radius:20px;',
    '  background:rgba(14,165,233,0.12);',
    '  color:#38bdf8;',
    '  border:1px solid rgba(14,165,233,0.25);',
    '  font-size:11px;font-weight:600;',
    '  margin-top:4px;',
    '}',
    '.c-menu-card--greyed{',
    '  opacity:.4;pointer-events:none;cursor:not-allowed;',
    '  border-color:rgba(100,116,139,0.3)!important;',
    '}',
    '.c-menu-card--greyed::after{',
    '  content:"Unavailable";',
    '  position:absolute;bottom:6px;right:8px;',
    '  font-size:9px;font-weight:700;letter-spacing:.05em;',
    '  color:#64748b;text-transform:uppercase;',
    '}',
  ].join('');
  document.head.appendChild(s);
}());