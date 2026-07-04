// ============================================================
// Phase 3.0 — Customer Digital Menu  (order.js)
// Handles: QR validation → session init → welcome → menu browse
// Zero dependencies. Communicates only with real backend APIs.
// ============================================================

'use strict';

// ── State ──────────────────────────────────────────────────────────────────────
const STATE = {
  sessionToken:          null,
  restaurantName:        '',
  tableId:               '',
  tableName:             '',
  floor:                 '',
  logoUrl:               '',
  address:               '',
  welcomeMessage:        '',
  allItems:              [],     // full available menu
  categories:            [],     // ordered category list
  activeCategory:        'all',  // current category filter
  searchQuery:           '',
  // Phase 6.0 — QR Online Payment
  qrPaymentPolicy:       'pay_after',   // cash_only | online_only | cash_or_online | pay_before | pay_after
  onlinePaymentsEnabled: false,
};

// ── API base ───────────────────────────────────────────────────────────────────
// When order.html is served from the backend directly (same origin), API stays ''.
// When served from a Cloudflare tunnel, the QR URL carries ?api=https://xyz.trycloudflare.com
// so we know where to send API calls regardless of which page served the HTML.
const _apiParam = new URLSearchParams(window.location.search).get('api');
const API = _apiParam ? _apiParam.replace(/\/$/, '') : '';   // strip trailing slash

// ── Screen management ──────────────────────────────────────────────────────────
const screens = {
  loading: document.getElementById('screen-loading'),
  error:   document.getElementById('screen-error'),
  welcome: document.getElementById('screen-welcome'),
  menu:    document.getElementById('screen-menu'),
  confirm: document.getElementById('screen-confirm'),
};

function showScreen(name) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  const target = screens[name];
  if (!target) return;
  target.classList.add('active', 'screen-fade-in');
  // Remove animation class after it finishes so it can be re-triggered
  target.addEventListener('animationend', () => target.classList.remove('screen-fade-in'), { once: true });
}

// ── Entry point ────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', init);

async function init() {
  showScreen('loading');

  // 1. Parse QR params from URL
  const params = new URLSearchParams(window.location.search);
  const qrToken = params.get('k');

  if (!qrToken) {
    return showError('INVALID_QR', 'No QR token found in this link.', false);
  }

  // 2. Validate QR and start customer session
  let validationData;
  try {
    const resp = await fetch(`${API}/api/customer/validate-qr`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ qrToken }),
    });
    validationData = await resp.json();
    if (!resp.ok) {
      return showError(
        validationData.error || 'ERROR',
        validationData.message || 'Could not validate QR code.',
        resp.status >= 500
      );
    }
  } catch (netErr) {
    return showError('NETWORK_ERROR', 'Could not connect to the server. Check your internet connection.', true);
  }

  // 3. Persist session
  STATE.sessionToken   = validationData.sessionToken;
  STATE.restaurantName = validationData.restaurantName;
  STATE.tableId        = validationData.tableId;
  STATE.tableName      = validationData.tableName;
  STATE.floor          = validationData.floor;
  STATE.logoUrl        = validationData.logoUrl;
  STATE.address        = validationData.address;
  STATE.welcomeMessage = validationData.welcomeMessage;

  // Phase 6.0 — load payment config (non-blocking)
  if (validationData.qrPaymentPolicy) {
    STATE.qrPaymentPolicy       = validationData.qrPaymentPolicy;
    STATE.onlinePaymentsEnabled = !!validationData.onlinePaymentsEnabled;
  } else {
    // Fallback: fetch from dedicated endpoint
    fetch(`${API}/api/customer/payment-config`, {
      headers: { 'X-Customer-Session': validationData.sessionToken },
    }).then(r => r.json()).then(cfg => {
      STATE.qrPaymentPolicy       = cfg.qrPaymentPolicy       || 'pay_after';
      STATE.onlinePaymentsEnabled = !!cfg.onlinePaymentsEnabled;
    }).catch(() => { /* non-fatal — cash fallback */ });
  }

  // 4. Pre-fetch menu in background while showing welcome
  fetchMenu(); // fire and forget — menu screen waits for it

  // 5. Populate + show welcome screen
  populateWelcome();
  showScreen('welcome');
}

// ── Error screen ───────────────────────────────────────────────────────────────
const ERROR_ICONS = {
  INVALID_QR:        '🚫',
  QR_NOT_FOUND:      '🔍',
  QR_INACTIVE:       '⛔',
  RESTAURANT_NOT_FOUND: '🏪',
  TABLE_INACTIVE:    '🪑',
  SESSION_INVALID:   '⏱️',
  NETWORK_ERROR:     '📶',
  SERVER_ERROR:      '⚙️',
};

function showError(code, message, canRetry) {
  document.getElementById('error-icon').textContent   = ERROR_ICONS[code] || '⚠️';
  document.getElementById('error-title').textContent  = friendlyErrorTitle(code);
  document.getElementById('error-body').textContent   = message;
  const retryBtn = document.getElementById('btn-retry');
  retryBtn.style.display = canRetry ? '' : 'none';
  showScreen('error');
}

function friendlyErrorTitle(code) {
  const map = {
    INVALID_QR:        'Invalid QR Code',
    QR_NOT_FOUND:      'QR Code Not Found',
    QR_INACTIVE:       'QR Code Inactive',
    RESTAURANT_NOT_FOUND: 'Restaurant Not Found',
    TABLE_INACTIVE:    'Table Unavailable',
    SESSION_INVALID:   'Session Expired',
    NETWORK_ERROR:     'Connection Error',
    SERVER_ERROR:      'Service Unavailable',
  };
  return map[code] || 'Something Went Wrong';
}

window.retryFromStart = function () {
  window.location.reload();
};

// ── Welcome screen ─────────────────────────────────────────────────────────────
function populateWelcome() {
  document.title = STATE.restaurantName || 'Menu';

  // Logo
  const logoEl      = document.getElementById('welcome-logo');
  const fallbackEl  = document.getElementById('welcome-logo-fallback');
  if (STATE.logoUrl) {
    logoEl.src = STATE.logoUrl;
    logoEl.style.display = '';
    fallbackEl.style.display = 'none';
    logoEl.onerror = () => { logoEl.style.display = 'none'; fallbackEl.style.display = ''; };
  } else {
    logoEl.style.display    = 'none';
    fallbackEl.style.display = '';
  }

  document.getElementById('welcome-rest-name').textContent  = STATE.restaurantName;
  document.getElementById('welcome-table-badge').textContent = `Table ${STATE.tableName}`;
  document.getElementById('welcome-msg').textContent         = STATE.welcomeMessage;

  const addr = document.getElementById('welcome-address');
  addr.textContent = STATE.address || '';
  addr.style.display = STATE.address ? '' : 'none';
}

window.showWelcome = function () {
  showScreen('welcome');
};

// ── Menu fetch ─────────────────────────────────────────────────────────────────
let _menuFetchPromise = null;

function fetchMenu() {
  _menuFetchPromise = fetch(`${API}/api/customer/menu`, {
    headers: { 'X-Customer-Session': STATE.sessionToken },
  }).then(r => {
    if (!r.ok) return r.json().then(d => Promise.reject(d));
    return r.json();
  });
  return _menuFetchPromise;
}

// ── Show menu (called from welcome button) ─────────────────────────────────────
window.showMenu = async function () {
  // Show loading briefly if menu hasn't arrived yet
  if (!STATE.allItems.length && !_menuFetchPromise) {
    fetchMenu();
  }

  showScreen('loading');

  let data;
  try {
    data = await _menuFetchPromise;
  } catch (err) {
    return showError(
      err.error || 'SERVER_ERROR',
      err.message || 'Could not load the menu. Please try again.',
      true
    );
  }

  STATE.allItems  = data.items    || [];
  STATE.categories = data.categories || [];

  buildMenuHeader();
  renderMenu();
  showScreen('menu');
};

// ── Menu header ────────────────────────────────────────────────────────────────
function buildMenuHeader() {
  // Mini logo in header
  const miniLogo = document.getElementById('menu-logo');
  if (STATE.logoUrl) {
    miniLogo.src = STATE.logoUrl;
    miniLogo.style.display = '';
    miniLogo.onerror = () => { miniLogo.style.display = 'none'; };
  } else {
    miniLogo.style.display = 'none';
  }

  document.getElementById('menu-rest-name').textContent  = STATE.restaurantName;
  document.getElementById('menu-table-label').textContent = `Table ${STATE.tableName}`;

  // Build category tabs
  buildCategoryTabs();
}

function buildCategoryTabs() {
  const container = document.getElementById('cat-tabs');
  container.innerHTML = '';

  // "All" tab
  container.appendChild(makeCatTab('all', `All (${STATE.allItems.length})`));

  // Per-category tabs
  STATE.categories.forEach(cat => {
    const count = STATE.allItems.filter(i => i.category === cat).length;
    container.appendChild(makeCatTab(cat, `${cat} (${count})`));
  });

  setActiveTab(STATE.activeCategory);
}

function makeCatTab(id, label) {
  const btn = document.createElement('button');
  btn.className    = 'cat-tab';
  btn.dataset.cat  = id;
  btn.textContent  = label;
  btn.setAttribute('role', 'tab');
  btn.onclick = () => {
    STATE.activeCategory = id;
    STATE.searchQuery    = '';
    document.getElementById('search-input').value = '';
    document.getElementById('search-clear').style.display = 'none';
    setActiveTab(id);
    renderMenu();
    // Scroll section into view
    if (id !== 'all') {
      requestAnimationFrame(() => {
        const sectionEl = document.getElementById(`cat-section-${slugify(id)}`);
        if (sectionEl) {
          const headerH = document.querySelector('.menu-header').offsetHeight;
          const top = sectionEl.getBoundingClientRect().top + window.scrollY - headerH - 12;
          window.scrollTo({ top, behavior: 'smooth' });
        }
      });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };
  return btn;
}

function setActiveTab(id) {
  document.querySelectorAll('.cat-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.cat === id);
    btn.setAttribute('aria-selected', btn.dataset.cat === id);
  });
  // Scroll active tab into view within the horizontal scroll container
  const activeBtn = document.querySelector(`.cat-tab[data-cat="${CSS.escape(id)}"]`);
  if (activeBtn) {
    activeBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
}

// ── Render menu items ──────────────────────────────────────────────────────────
function renderMenu() {
  const body = document.getElementById('menu-body');
  const noResults = document.getElementById('no-results');
  body.innerHTML = '';
  noResults.style.display = 'none';

  const query = STATE.searchQuery.trim().toLowerCase();

  // Filter items
  let filtered = STATE.allItems;

  if (query) {
    filtered = filtered.filter(item =>
      item.name.toLowerCase().includes(query) ||
      (item.category || '').toLowerCase().includes(query)
    );
  }

  if (STATE.activeCategory !== 'all' && !query) {
    filtered = filtered.filter(item => item.category === STATE.activeCategory);
  }

  if (filtered.length === 0) {
    if (query) {
      document.getElementById('no-results-query').textContent = STATE.searchQuery;
      noResults.style.display = 'flex';
    }
    return;
  }

  // Group by category
  const groups = new Map();
  const catOrder = query ? STATE.categories : (STATE.activeCategory === 'all' ? STATE.categories : [STATE.activeCategory]);

  catOrder.forEach(cat => {
    const items = filtered.filter(i => i.category === cat);
    if (items.length) groups.set(cat, items);
  });

  // Items with no recognized category
  const uncategorized = filtered.filter(i => !catOrder.includes(i.category));
  if (uncategorized.length) {
    const cat = uncategorized[0].category || 'Uncategorised';
    groups.set(cat, uncategorized);
  }

  // Render each group
  groups.forEach((items, cat) => {
    const section = document.createElement('section');
    section.className = 'cat-section';
    section.id = `cat-section-${slugify(cat)}`;

    const title = document.createElement('h2');
    title.className = 'cat-section-title';
    title.innerHTML = `${escHtml(cat)}<span class="cat-count">${items.length}</span>`;
    section.appendChild(title);

    const grid = document.createElement('div');
    grid.className = 'item-grid';

    items.forEach(item => {
      grid.appendChild(buildItemCard(item));
    });

    section.appendChild(grid);
    body.appendChild(section);
  });

  // Re-init scroll spy after every render so category tabs track scrolling correctly
  requestAnimationFrame(initScrollSpy);
}

// ── Build individual item card ─────────────────────────────────────────────────
function buildItemCard(item) {
  const card = document.createElement('div');
  card.className = 'item-card' + (item.available === false ? ' unavailable' : '');
  card.dataset.itemId = item._id;

  // Type indicator (veg dot — default veg; no foodType field in schema)
  const typeDot = document.createElement('div');
  typeDot.className = 'item-type-dot veg';
  card.appendChild(typeDot);

  // Info column
  const info = document.createElement('div');
  info.className = 'item-info';

  // Name
  const name = document.createElement('div');
  name.className = 'item-name';
  name.textContent = item.name;
  info.appendChild(name);

  // Price row
  const priceRow = document.createElement('div');
  priceRow.className = 'item-price-row';

  if (item.type === 'half-full') {
    const wrap = document.createElement('div');
    wrap.className = 'item-price-half-full';
    if (item.half_price > 0) wrap.appendChild(makePriceTag('Half', item.half_price));
    if (item.full_price  > 0) wrap.appendChild(makePriceTag('Full', item.full_price));
    priceRow.appendChild(wrap);
  } else if (item.variants && item.variants.length > 0) {
    const prices = item.variants.map(v => v.price || 0).filter(Boolean);
    if (prices.length) {
      const priceEl = document.createElement('span');
      priceEl.className = 'item-price';
      const min = Math.min(...prices), max = Math.max(...prices);
      priceEl.textContent = min === max ? `₹${min}` : `₹${min} – ₹${max}`;
      priceRow.appendChild(priceEl);
    }
  } else {
    const priceEl = document.createElement('span');
    priceEl.className = 'item-price';
    priceEl.textContent = item.fixed_price > 0 ? `₹${item.fixed_price}` : 'Price on request';
    priceRow.appendChild(priceEl);
  }

  if (item.available === false) {
    const badge = document.createElement('span');
    badge.className = 'unavail-badge';
    badge.textContent = 'Unavailable';
    priceRow.appendChild(badge);
  }

  info.appendChild(priceRow);

  // Variants chip list (preview, ≤4)
  if (item.variants && item.variants.length > 1) {
    const varRow = document.createElement('div');
    varRow.className = 'item-variants';
    item.variants.slice(0, 4).forEach(v => {
      const chip = document.createElement('span');
      chip.className = 'variant-chip';
      chip.innerHTML = `<strong>${escHtml(v.name || '')}</strong> ₹${v.price || 0}`;
      varRow.appendChild(chip);
    });
    if (item.variants.length > 4) {
      const more = document.createElement('span');
      more.className = 'variant-chip';
      more.textContent = `+${item.variants.length - 4} more`;
      varRow.appendChild(more);
    }
    info.appendChild(varRow);
  }

  // ── Phase 4: Add / qty control ───────────────────────────────────────────
  if (item.available !== false) {
    const ctrlWrap = document.createElement('div');
    ctrlWrap.id = `item-ctrl-${item._id}`;
    info.appendChild(ctrlWrap);
    _renderItemControl(item, ctrlWrap);
  }

  card.appendChild(info);
  return card;
}

// Render either [+ Add] button or inline stepper for a given item
function _renderItemControl(item, container) {
  container.innerHTML = '';
  const cartQty = CART.getTotalQtyForItem(String(item._id));

  if (cartQty === 0) {
    // "Add" button
    const btn = document.createElement('button');
    btn.className = 'item-add-btn';
    btn.textContent = '+ Add';
    btn.onclick = () => openItemSheet(item);
    container.appendChild(btn);
  } else {
    // Inline stepper
    const stepper = document.createElement('div');
    stepper.className = 'item-qty-stepper';

    const minus = document.createElement('button');
    minus.className = 'item-qty-btn';
    minus.textContent = '−';
    minus.setAttribute('aria-label', 'Decrease');
    minus.onclick = () => {
      if (cartQty === 1) {
        CART.removeAllForItem(String(item._id));
      } else {
        // Decrease last-added entry
        CART.decreaseLastForItem(String(item._id));
      }
      _refreshItemControl(item);
      updateCartFab();
    };

    const numEl = document.createElement('span');
    numEl.className = 'item-qty-num';
    numEl.textContent = cartQty;

    const plus = document.createElement('button');
    plus.className = 'item-qty-btn';
    plus.textContent = '+';
    plus.setAttribute('aria-label', 'Increase');
    plus.onclick = () => openItemSheet(item);

    stepper.appendChild(minus);
    stepper.appendChild(numEl);
    stepper.appendChild(plus);
    container.appendChild(stepper);
  }
}

function _refreshItemControl(item) {
  const container = document.getElementById(`item-ctrl-${item._id}`);
  if (container) _renderItemControl(item, container);
}

function makePriceTag(label, price) {
  const tag = document.createElement('span');
  tag.className = 'price-tag';
  tag.innerHTML = `<span class="size-label">${escHtml(label)}</span> ₹${price}`;
  return tag;
}

// ── Search ─────────────────────────────────────────────────────────────────────
window.handleSearch = function (value) {
  STATE.searchQuery    = value;
  STATE.activeCategory = value ? 'all' : STATE.activeCategory;
  document.getElementById('search-clear').style.display = value ? '' : 'none';
  if (value) setActiveTab('all');
  renderMenu();
};

window.clearSearch = function () {
  STATE.searchQuery = '';
  document.getElementById('search-input').value = '';
  document.getElementById('search-clear').style.display = 'none';
  renderMenu();
};

// ── Intersection Observer: sync active tab while scrolling ─────────────────────
function initScrollSpy() {
  const headerEl = document.querySelector('.menu-header');

  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const cat = entry.target.dataset.category;
        if (cat && !STATE.searchQuery) {
          setActiveTab(cat);
        }
      }
    });
  }, {
    rootMargin: `-${headerEl ? headerEl.offsetHeight + 20 : 160}px 0px -60% 0px`,
    threshold:  0,
  });

  document.querySelectorAll('.cat-section').forEach(sec => {
    const cat = sec.id.replace('cat-section-', '').replace(/-/g, ' ');
    sec.dataset.category = STATE.categories.find(c => slugify(c) === sec.id.replace('cat-section-', '')) || cat;
    observer.observe(sec);
  });
}

// ── Utilities ──────────────────────────────────────────────────────────────────
function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugify(str) {
  return String(str).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ============================================================
// Phase 4.0 — Cart, Sheets, Order Placement
// ============================================================

// ── Cart data store ────────────────────────────────────────────────────────────
// Each entry: { cartId, itemId, name, type, variantName, size, note, quantity, unitPrice, lineTotal }
const CART = (() => {
  let _entries = [];
  let _nextId  = 1;

  return {
    entries() { return _entries; },

    add(entry) {
      _entries.push({ ...entry, cartId: _nextId++ });
    },

    updateQty(cartId, delta) {
      const e = _entries.find(x => x.cartId === cartId);
      if (!e) return;
      e.quantity = Math.max(1, Math.min(99, e.quantity + delta));
      e.lineTotal = e.unitPrice * e.quantity;
    },

    remove(cartId) {
      _entries = _entries.filter(x => x.cartId !== cartId);
    },

    removeAllForItem(itemId) {
      _entries = _entries.filter(x => x.itemId !== itemId);
    },

    decreaseLastForItem(itemId) {
      // Find last entry for this itemId and decrement qty
      for (let i = _entries.length - 1; i >= 0; i--) {
        if (_entries[i].itemId === itemId) {
          _entries[i].quantity -= 1;
          _entries[i].lineTotal = _entries[i].unitPrice * _entries[i].quantity;
          if (_entries[i].quantity <= 0) _entries.splice(i, 1);
          return;
        }
      }
    },

    getTotalQtyForItem(itemId) {
      return _entries.filter(x => x.itemId === itemId).reduce((s, x) => s + x.quantity, 0);
    },

    totalItems() { return _entries.reduce((s, e) => s + e.quantity, 0); },

    clear() { _entries = []; },
  };
})();

// ── Totals cache (from server) ─────────────────────────────────────────────────
let _lastTotals = { subtotal: 0, taxAmount: 0, taxRate: 0, taxLabel: '', taxInclusive: false, grandTotal: 0 };

// ── Cart FAB ──────────────────────────────────────────────────────────────────
function updateCartFab() {
  const fab   = document.getElementById('cart-fab');
  const badge = document.getElementById('cart-fab-badge');
  const total = CART.totalItems();
  if (total > 0) {
    fab.style.display = '';
    badge.textContent = total;
  } else {
    fab.style.display = 'none';
  }
}

// ── Sheet helpers ──────────────────────────────────────────────────────────────
function _openSheet(sheetId, backdropId) {
  document.getElementById(backdropId).classList.add('open');
  document.getElementById(sheetId).classList.add('open');
  document.body.style.overflow = 'hidden';
}
function _closeSheet(sheetId, backdropId) {
  document.getElementById(backdropId).classList.remove('open');
  document.getElementById(sheetId).classList.remove('open');
  document.body.style.overflow = '';
}

// ── Item detail sheet ──────────────────────────────────────────────────────────
let _sheetItem   = null;
let _sheetQty    = 1;
let _sheetChoice = null;   // { variantName?, size?, unitPrice }

window.openItemSheet = function (item) {
  _sheetItem   = item;
  _sheetQty    = 1;
  _sheetChoice = null;

  document.getElementById('item-sheet-name').textContent = item.name;
  document.getElementById('item-note').value             = '';

  const sizeSection    = document.getElementById('size-section');
  const variantSection = document.getElementById('variant-section');

  // Build selectors
  if (item.type === 'half-full') {
    sizeSection.style.display    = '';
    variantSection.style.display = 'none';

    const opts = document.getElementById('size-options');
    opts.innerHTML = '';

    const sizes = [];
    if ((item.half_price || 0) > 0) sizes.push({ label: 'Half', price: item.half_price, size: 'half' });
    if ((item.full_price || 0) > 0) sizes.push({ label: 'Full', price: item.full_price, size: 'full' });

    sizes.forEach((s, idx) => {
      const btn = document.createElement('button');
      btn.className = 'size-option' + (idx === 0 ? ' selected' : '');
      btn.innerHTML = `<span class="opt-label">${escHtml(s.label)}</span><span class="opt-price">₹${s.price}</span>`;
      btn.onclick = () => {
        document.querySelectorAll('.size-option').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        _sheetChoice = { size: s.size, unitPrice: s.price };
        _updateSheetTotal();
      };
      opts.appendChild(btn);
      if (idx === 0) _sheetChoice = { size: s.size, unitPrice: s.price };
    });

  } else if (item.variants && item.variants.length > 0) {
    sizeSection.style.display    = 'none';
    variantSection.style.display = '';

    const opts = document.getElementById('variant-options');
    opts.innerHTML = '';

    item.variants.forEach((v, idx) => {
      const btn = document.createElement('button');
      btn.className = 'variant-option' + (idx === 0 ? ' selected' : '');
      btn.innerHTML = `<span class="opt-label">${escHtml(v.name || '')}</span><span class="opt-price">₹${v.price || 0}</span>`;
      btn.onclick = () => {
        document.querySelectorAll('.variant-option').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        _sheetChoice = { variantName: v.name, unitPrice: v.price || 0 };
        _updateSheetTotal();
      };
      opts.appendChild(btn);
      if (idx === 0) _sheetChoice = { variantName: v.name, unitPrice: v.price || 0 };
    });

  } else {
    sizeSection.style.display    = 'none';
    variantSection.style.display = 'none';
    _sheetChoice = { unitPrice: item.fixed_price || 0 };
  }

  document.getElementById('sheet-qty-val').textContent = _sheetQty;
  _updateSheetTotal();
  _openSheet('item-sheet', 'item-sheet-backdrop');
};

window.closeItemSheet = function () {
  _closeSheet('item-sheet', 'item-sheet-backdrop');
};

window.sheetQtyChange = function (delta) {
  _sheetQty = Math.max(1, Math.min(99, _sheetQty + delta));
  document.getElementById('sheet-qty-val').textContent = _sheetQty;
  _updateSheetTotal();
};

function _updateSheetTotal() {
  const price = _sheetChoice ? _sheetChoice.unitPrice : 0;
  document.getElementById('item-sheet-price').textContent = `₹${price}`;
  document.getElementById('sheet-line-total').textContent = `₹${price * _sheetQty}`;
}

window.confirmAddToCart = function () {
  if (!_sheetItem || !_sheetChoice) return;

  const note = document.getElementById('item-note').value.trim().slice(0, 200);

  CART.add({
    itemId:      String(_sheetItem._id),
    name:        _sheetItem.name,
    type:        _sheetItem.type,
    variantName: _sheetChoice.variantName || null,
    size:        _sheetChoice.size        || null,
    note,
    quantity:    _sheetQty,
    unitPrice:   _sheetChoice.unitPrice,
    lineTotal:   _sheetChoice.unitPrice * _sheetQty,
  });

  closeItemSheet();
  updateCartFab();
  _refreshItemControl(_sheetItem);
};

// ── Cart sheet ─────────────────────────────────────────────────────────────────
window.openCart = async function () {
  renderCartSheet();
  _openSheet('cart-sheet', 'cart-sheet-backdrop');
  await fetchAndShowTotals();
};

window.closeCart = function () {
  _closeSheet('cart-sheet', 'cart-sheet-backdrop');
};

function renderCartSheet() {
  const list = document.getElementById('cart-items-list');
  list.innerHTML = '';
  const entries = CART.entries();
  const err = document.getElementById('cart-error');
  err.style.display = 'none';

  if (entries.length === 0) {
    list.innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:20px 0;font-size:.9rem;">Your cart is empty.</p>';
    document.getElementById('cart-totals').style.display = 'none';
    document.getElementById('btn-proceed').disabled = true;
    return;
  }

  entries.forEach(entry => {
    const row = document.createElement('div');
    row.className = 'cart-item-row';

    // Left
    const left = document.createElement('div');
    left.className = 'cart-item-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'cart-item-name';
    nameEl.textContent = entry.name;
    left.appendChild(nameEl);

    const meta = [];
    if (entry.variantName) meta.push(entry.variantName);
    if (entry.size)        meta.push(entry.size.charAt(0).toUpperCase() + entry.size.slice(1));
    if (meta.length) {
      const metaEl = document.createElement('div');
      metaEl.className = 'cart-item-meta';
      metaEl.textContent = meta.join(' · ');
      left.appendChild(metaEl);
    }
    if (entry.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'cart-item-note';
      noteEl.textContent = `"${entry.note}"`;
      left.appendChild(noteEl);
    }

    // Right
    const right = document.createElement('div');
    right.className = 'cart-item-right';

    const priceEl = document.createElement('div');
    priceEl.className = 'cart-item-price';
    priceEl.textContent = `₹${entry.lineTotal}`;
    right.appendChild(priceEl);

    const stepper = document.createElement('div');
    stepper.className = 'cart-item-stepper';

    const minusBtn = document.createElement('button');
    minusBtn.textContent = '−';
    minusBtn.setAttribute('aria-label', 'Decrease');
    minusBtn.onclick = () => {
      if (entry.quantity <= 1) {
        CART.remove(entry.cartId);
        const srcItem = STATE.allItems.find(i => String(i._id) === entry.itemId);
        if (srcItem) _refreshItemControl(srcItem);
      } else {
        CART.updateQty(entry.cartId, -1);
      }
      renderCartSheet();
      updateCartFab();
      fetchAndShowTotals();
    };

    const numEl = document.createElement('span');
    numEl.textContent = entry.quantity;

    const plusBtn = document.createElement('button');
    plusBtn.textContent = '+';
    plusBtn.setAttribute('aria-label', 'Increase');
    plusBtn.onclick = () => {
      CART.updateQty(entry.cartId, +1);
      renderCartSheet();
      updateCartFab();
      fetchAndShowTotals();
    };

    stepper.appendChild(minusBtn);
    stepper.appendChild(numEl);
    stepper.appendChild(plusBtn);
    right.appendChild(stepper);

    row.appendChild(left);
    row.appendChild(right);
    list.appendChild(row);
  });

  document.getElementById('btn-proceed').disabled = false;
}

async function fetchAndShowTotals() {
  const entries = CART.entries();
  const totalsBlock = document.getElementById('cart-totals');
  if (!entries.length) { totalsBlock.style.display = 'none'; return; }

  try {
    const resp = await fetch(`${API}/api/customer/calculate-totals`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Customer-Session': STATE.sessionToken },
      body:    JSON.stringify({ items: entries.map(e => ({ itemId: e.itemId, quantity: e.quantity, variantName: e.variantName, size: e.size })) }),
    });
    const data = await resp.json();
    if (!resp.ok) return;

    _lastTotals = data;

    document.getElementById('totals-subtotal').textContent = `₹${data.subtotal}`;
    document.getElementById('totals-grand').textContent    = `₹${data.grandTotal}`;

    const taxRow = document.getElementById('totals-tax-row');
    if (data.taxRate > 0) {
      taxRow.style.display = '';
      document.getElementById('totals-tax-label').textContent = data.taxLabel || `GST (${data.taxRate}%)`;
      document.getElementById('totals-tax-amt').textContent   = `₹${data.taxAmount}`;
    } else {
      taxRow.style.display = 'none';
    }

    totalsBlock.style.display = '';
  } catch (_) {
    // Non-fatal — cart still shows, but populate _lastTotals from client-side
    // data so the review sheet never displays ₹0 if the server call failed.
    const clientSubtotal = entries.reduce((s, e) => s + e.lineTotal, 0);
    _lastTotals = { subtotal: clientSubtotal, taxAmount: 0, taxRate: 0, taxLabel: '', taxInclusive: false, grandTotal: clientSubtotal };
  }
}

// ── Customer info sheet ────────────────────────────────────────────────────────
window.proceedToCustomerInfo = async function () {
  // First validate the cart server-side
  const btnProceed = document.getElementById('btn-proceed');
  const err = document.getElementById('cart-error');
  err.style.display = 'none';
  btnProceed.disabled = true;
  btnProceed.innerHTML = '<span class="btn-spinner"></span> Checking…';

  try {
    const entries = CART.entries();
    const resp = await fetch(`${API}/api/customer/validate-cart`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Customer-Session': STATE.sessionToken },
      body:    JSON.stringify({
        items: entries.map(e => ({
          itemId:      e.itemId,
          quantity:    e.quantity,
          variantName: e.variantName,
          size:        e.size,
          note:        e.note,
        })),
      }),
    });
    const data = await resp.json();

    if (!resp.ok) {
      err.textContent   = data.message || 'Some items are unavailable. Please review your cart.';
      err.style.display = '';
      btnProceed.disabled  = false;
      btnProceed.textContent = 'Proceed to Order';
      return;
    }

    closeCart();
    _openSheet('info-sheet', 'info-sheet-backdrop');

  } catch (_) {
    err.textContent   = 'Network error. Please check your connection.';
    err.style.display = '';
    btnProceed.disabled  = false;
    btnProceed.textContent = 'Proceed to Order';
  }
};

window.closeCustomerInfo = function () {
  _closeSheet('info-sheet', 'info-sheet-backdrop');
};

// ── Order review sheet ─────────────────────────────────────────────────────────
window.proceedToReview = function () {
  const nameVal  = document.getElementById('cust-name').value.trim();
  const phoneVal = document.getElementById('cust-phone').value.trim().replace(/\D/g, '');
  const err      = document.getElementById('info-error');
  err.style.display = 'none';

  // Both optional — just basic sanity
  if (phoneVal && phoneVal.length < 10) {
    err.textContent   = 'Please enter a valid 10-digit mobile number.';
    err.style.display = '';
    return;
  }

  closeCustomerInfo();

  // Populate review sheet
  document.getElementById('review-rest-name').textContent  = STATE.restaurantName;
  document.getElementById('review-table-name').textContent = STATE.tableName;

  // Item list
  const reviewList = document.getElementById('review-items-list');
  reviewList.innerHTML = '';
  CART.entries().forEach(entry => {
    const row = document.createElement('div');
    row.className = 'review-item-row';

    const nameCol = document.createElement('span');
    nameCol.className = 'review-item-name';
    const label = [entry.name, entry.variantName, entry.size ? entry.size.charAt(0).toUpperCase() + entry.size.slice(1) : null].filter(Boolean).join(' · ');
    nameCol.textContent = label;

    const qtyCol = document.createElement('span');
    qtyCol.className = 'review-item-qty';
    qtyCol.textContent = `×${entry.quantity}`;

    const priceCol = document.createElement('span');
    priceCol.className = 'review-item-price';
    priceCol.textContent = `₹${entry.lineTotal}`;

    row.appendChild(nameCol);
    row.appendChild(qtyCol);
    row.appendChild(priceCol);
    reviewList.appendChild(row);
  });

  // Totals
  document.getElementById('review-subtotal').textContent = `₹${_lastTotals.subtotal}`;
  document.getElementById('review-grand').textContent    = `₹${_lastTotals.grandTotal}`;
  const revTaxRow = document.getElementById('review-tax-row');
  if (_lastTotals.taxRate > 0) {
    revTaxRow.style.display = '';
    document.getElementById('review-tax-label').textContent = _lastTotals.taxLabel || `GST (${_lastTotals.taxRate}%)`;
    document.getElementById('review-tax-amt').textContent   = `₹${_lastTotals.taxAmount}`;
  } else {
    revTaxRow.style.display = 'none';
  }

  document.getElementById('review-error').style.display = 'none';
  const placeBtn = document.getElementById('btn-place-order');
  placeBtn.disabled    = false;
  placeBtn.textContent = 'Place Order';

  _openSheet('review-sheet', 'review-sheet-backdrop');
};

window.closeReview = function () {
  _closeSheet('review-sheet', 'review-sheet-backdrop');
};

// ── Place order ────────────────────────────────────────────────────────────────
window.placeOrder = async function () {
  const btn = document.getElementById('btn-place-order');
  const err = document.getElementById('review-error');
  err.style.display = 'none';
  btn.disabled  = true;
  btn.innerHTML = '<span class="btn-spinner"></span> Placing order…';

  const entries       = CART.entries();
  const customerName  = document.getElementById('cust-name').value.trim();
  const customerPhone = document.getElementById('cust-phone').value.trim().replace(/\D/g, '');

  // Phase 6.0 — determine payment method based on policy
  const policy   = STATE.qrPaymentPolicy       || 'pay_after';
  const onlineOk = STATE.onlinePaymentsEnabled && policy !== 'cash_only';
  const cashOk   = policy !== 'online_only';
  // online_only → force online; cash_only / pay_after → force cash; cash_or_online / pay_before → customer chooses
  const needsChoice = (policy === 'cash_or_online' || policy === 'pay_before') && onlineOk && cashOk;

  // If policy requires online but Razorpay not configured — block order with clear message
  if (policy === 'online_only' && !onlineOk) {
    err.textContent   = 'Online payment is required but not configured. Please ask staff for assistance.';
    err.style.display = '';
    btn.disabled      = false;
    btn.textContent   = 'Place Order';
    return;
  }

  try {
    const resp = await fetch(`${API}/api/customer/place-order`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Customer-Session': STATE.sessionToken },
      body:    JSON.stringify({
        items: entries.map(e => ({
          itemId:      e.itemId,
          quantity:    e.quantity,
          variantName: e.variantName,
          size:        e.size,
          note:        e.note,
        })),
        customerName,
        customerPhone,
        paymentMethod: onlineOk && !cashOk ? 'online' : 'cash',  // backend field
      }),
    });

    const data = await resp.json();

    if (!resp.ok) {
      // Duplicate order — show confirmation with existing orderId
      if (resp.status === 409 && data.orderId) {
        _showConfirmation({ orderId: data.orderId, orderNumber: data.orderNumber, grandTotal: _lastTotals.grandTotal, itemCount: entries.length, paymentMethod: 'cash' });
        return;
      }
      err.textContent   = data.message || 'Could not place your order. Please try again.';
      err.style.display = '';
      btn.disabled      = false;
      btn.textContent   = 'Place Order';
      return;
    }

    // Success — decide what to do next
    const itemCount   = entries.length;   // capture before CART.clear()
    const orderId     = data.orderId;
    const orderNumber = data.orderNumber;
    const grandTotal  = data.grandTotal || _lastTotals.grandTotal;

    closeReview();

    // Phase 6.0: if online payment is needed, open payment sheet
    // online_only → always open sheet (onlineOk guaranteed above)
    // cash_or_online / pay_before + onlineOk → customer chooses
    const shouldPayOnline = policy === 'online_only' || needsChoice;
    if (shouldPayOnline) {
      _openPaymentSheet({ orderId, orderNumber, grandTotal, itemCount, entries, needsChoice, cashOk });
      btn.disabled    = false;
      btn.textContent = 'Place Order';
      return;
    }

    // Cash / pay-after — go straight to confirmation
    CART.clear();
    updateCartFab();
    STATE.allItems.forEach(item => _refreshItemControl(item));
    _showConfirmation({ orderId, orderNumber, grandTotal, itemCount, paymentMethod: 'cash' });

  } catch (_) {
    err.textContent   = 'Network error. Please check your connection and try again.';
    err.style.display = '';
    btn.disabled      = false;
    btn.textContent   = 'Place Order';
  }
};

// ── Phase 6.0: Payment sheet ───────────────────────────────────────────────────
let _pendingPayment = null;   // { orderId, orderNumber, grandTotal, itemCount, entries }

function _openPaymentSheet({ orderId, orderNumber, grandTotal, itemCount, entries, needsChoice, cashOk }) {
  _pendingPayment = { orderId, orderNumber, grandTotal, itemCount, entries };

  const policy = STATE.qrPaymentPolicy || 'pay_after';
  document.getElementById('pay-sheet-amount').textContent = `₹${grandTotal}`;
  document.getElementById('pay-sheet-order').textContent  = `Order #${orderNumber || orderId}`;

  // Show cash option ONLY when policy allows it AND customer has a choice
  const cashBtn = document.getElementById('pay-btn-cash');
  if (cashBtn) cashBtn.style.display = (needsChoice && cashOk) ? '' : 'none';

  // Policy hint
  const hint = document.getElementById('pay-sheet-hint');
  if (hint) {
    hint.textContent = policy === 'online_only'
      ? 'This restaurant accepts online payment only.'
      : policy === 'pay_before'
        ? 'Payment is required before your order is sent to the kitchen.'
        : "Choose how you\u2019d like to pay.";
  }

  document.getElementById('pay-sheet-error').style.display = 'none';
  document.getElementById('pay-sheet-backdrop').style.display = '';
  document.getElementById('pay-sheet').classList.add('open');
}

function _closePaymentSheet() {
  document.getElementById('pay-sheet-backdrop').style.display = 'none';
  document.getElementById('pay-sheet').classList.remove('open');
}

window.payWithCash = function () {
  if (!_pendingPayment) return;
  const { orderId, orderNumber, grandTotal, itemCount, entries } = _pendingPayment;
  _pendingPayment = null;
  _closePaymentSheet();
  CART.clear();
  updateCartFab();
  STATE.allItems.forEach(item => _refreshItemControl(item));
  _showConfirmation({ orderId, orderNumber, grandTotal, itemCount, paymentMethod: 'cash' });
};

window.payWithRazorpay = async function () {
  if (!_pendingPayment) return;
  const { orderId, orderNumber, grandTotal, itemCount } = _pendingPayment;

  const errEl = document.getElementById('pay-sheet-error');
  const btn   = document.getElementById('pay-btn-online');
  errEl.style.display = 'none';
  btn.disabled  = true;
  btn.innerHTML = '<span class="btn-spinner"></span> Preparing payment…';

  try {
    // 1. Create Razorpay order server-side
    const createResp = await fetch(`${API}/api/customer/create-payment`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Customer-Session': STATE.sessionToken },
      body:    JSON.stringify({ orderId }),
    });
    const createData = await createResp.json();

    if (!createResp.ok) {
      throw new Error(createData.message || 'Could not initiate payment.');
    }

    if (createData.alreadyPaid) {
      _pendingPayment = null;
      _closePaymentSheet();
      CART.clear();
      updateCartFab();
      STATE.allItems.forEach(item => _refreshItemControl(item));
      _showConfirmation({ orderId, orderNumber, grandTotal, itemCount, paymentMethod: 'online' });
      return;
    }

    // 2. Open Razorpay Checkout
    const options = {
      key:         createData.key_id,
      amount:      createData.amount,
      currency:    createData.currency || 'INR',
      name:        STATE.restaurantName,
      description: `Order #${orderNumber || orderId} — Table ${STATE.tableName}`,
      order_id:    createData.razorpay_order_id,
      prefill: {
        name:    document.getElementById('cust-name')?.value.trim()  || '',
        contact: document.getElementById('cust-phone')?.value.trim() || '',
      },
      theme: { color: '#6366f1' },
      handler: async function (response) {
        // 3. Verify HMAC server-side
        try {
          const verifyResp = await fetch(`${API}/api/customer/verify-payment`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json', 'X-Customer-Session': STATE.sessionToken },
            body:    JSON.stringify({
              orderId,
              razorpay_order_id:   createData.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature:  response.razorpay_signature,
            }),
          });
          const verifyData = await verifyResp.json();
          if (!verifyResp.ok) throw new Error(verifyData.message || 'Payment verification failed.');

          _pendingPayment = null;
          _closePaymentSheet();
          CART.clear();
          updateCartFab();
          STATE.allItems.forEach(item => _refreshItemControl(item));
          _showConfirmation({ orderId, orderNumber, grandTotal, itemCount, paymentMethod: 'online' });
        } catch (vErr) {
          errEl.textContent   = vErr.message || 'Payment verification failed. Please contact staff.';
          errEl.style.display = '';
          btn.disabled  = false;
          btn.innerHTML = '💳 Pay Online';
        }
      },
      modal: {
        ondismiss: function () {
          btn.disabled  = false;
          btn.innerHTML = '💳 Pay Online';
        },
      },
    };

    if (!window.Razorpay) {
      throw new Error('Payment gateway not loaded. Please refresh and try again.');
    }
    const rzp = new window.Razorpay(options);
    rzp.open();
    btn.disabled  = false;
    btn.innerHTML = '💳 Pay Online';

  } catch (err) {
    errEl.textContent   = err.message || 'Payment failed. Please try again.';
    errEl.style.display = '';
    btn.disabled  = false;
    btn.innerHTML = '💳 Pay Online';
  }
};

function _showConfirmation(data) {
  document.getElementById('confirm-order-num').textContent  = data.orderNumber || data.orderId;
  document.getElementById('confirm-table').textContent      = STATE.tableName || STATE.tableId;
  document.getElementById('confirm-item-count').textContent = `${data.itemCount} item(s)`;
  document.getElementById('confirm-total').textContent      = `₹${data.grandTotal || _lastTotals.grandTotal}`;

  // Phase 6.0 — payment status row
  const payRow = document.getElementById('confirm-payment-row');
  const payVal = document.getElementById('confirm-payment-val');
  if (payRow && payVal) {
    const method = data.paymentMethod || 'cash';
    payVal.textContent  = method === 'online' ? '✅ Paid Online' : '💵 Pay at Counter';
    payVal.style.color  = method === 'online' ? '#16a34a' : '#b45309';
    payRow.style.display = '';
  }

  showScreen('confirm');
}

// ── Return to menu from confirmation ──────────────────────────────────────────
window.returnToMenu = function () {
  showScreen('menu');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  requestAnimationFrame(initScrollSpy);
};

// screens.confirm is registered at the top of the file with the other screens.