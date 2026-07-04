// ── Auth guard (Phase 4A hardened) ──────────────────────────
  // Use shared/auth.js getToken() if available; fallback to direct key read.
  const token = (typeof getToken === 'function')
    ? getToken()
    : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || '');

  if (!token) {
    // No session — redirect to login instead of silently proceeding
    console.warn('[Kitchen] No auth token found — redirecting to login.');
    if (typeof redirectToLogin === 'function') {
      redirectToLogin();
    } else {
      window.location.replace('../login/login.html');
    }
    // Stop kitchen script from running without a session
    throw new Error('[Kitchen] Auth required — execution halted.');
  }

  // Phase 4A: save workspace — 'kitchen' is a separate HTML page, not a dashboard tab.
  // On Electron restart, autoLoginCheck() in login.html reads this and navigates
  // directly to kitchen.html instead of the default role-based redirect.
  if (typeof TFSession !== 'undefined' && TFSession.saveWorkspace) {
    TFSession.saveWorkspace('kitchen');
    console.log('[Phase4A] Workspace saved → kitchen');
  } else {
    console.warn('[Phase4A] session-manager.js not loaded — kitchen workspace not saved.');
  }

  // ── Clock ──────────────────────────────────────────────────
  function updateClock() {
    const now = new Date();
    document.getElementById('clock').textContent =
      now.toLocaleTimeString('en-IN', { hour12: false });
  }
  updateClock();
  setInterval(updateClock, 1000);

  // ── Helpers ───────────────────────────────────────────────
  function formatTime(dateStr) {
    if (!dateStr) return '--:--';
    const d = new Date(dateStr);
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
  }

  function getTimeDiff(createdAt) {
    if (!createdAt) return { text: '0:00', minutes: 0 };
    const created = new Date(createdAt);
    const now = new Date();
    const diff = now.getTime() - created.getTime();
    const mins = Math.floor(diff / 60000);
    const secs = Math.floor((diff % 60000) / 1000);
    return { text: `${mins}:${secs < 10 ? '0' : ''}${secs}`, minutes: mins };
  }

  // Phase 7E.5.1: normalize raw backend table value → TableSessionManager key ("T1","F2" etc.)
  function _normalizeTableId(raw) {
    if (!raw) return null;
    var s = String(raw).trim();
    s = s.replace(/^table\s+/i, '').replace(/^tbl\s+/i, '').replace(/\s+/g, '');
    if (/^\d+$/.test(s)) s = 'T' + s;
    return s || null;
  }

  // Phase 7E.5.1: orderId → tableId cache so emit works even after card is removed from DOM
  let _orderTableCache = {};

  function getOrderType(order) {
    const src    = (order.source || '').toLowerCase();
    const table  = order.table || order.tableNumber || order.tableNo || '';
    if (table && String(table).trim()) return { label: 'TABLE ' + String(table).trim(), cls: 'table' };
    if (src === 'qr') return { label: 'QR ORDER', cls: 'table' };
    if (src === 'takeaway' || src === 'take away' || src === 'pickup') return { label: 'TAKEAWAY', cls: 'takeaway' };
    return { label: 'DINE-IN', cls: 'dine-in' };
  }

  function setStatus(online) {
    const dot   = document.getElementById('conn-dot');
    const label = document.getElementById('conn-label');
    if (online) {
      dot.classList.remove('offline');
      label.textContent = 'LIVE';
    } else {
      dot.classList.add('offline');
      label.textContent = 'OFFLINE';
    }
  }

  function showError(msg) {
    const bar = document.getElementById('error-bar');
    bar.textContent = '⚠ ' + msg;
    bar.classList.add('visible');
    setTimeout(() => bar.classList.remove('visible'), 4000);
  }

  // ── Render ────────────────────────────────────────────────
  // Track rendered order IDs to avoid re-animating existing cards
  let _renderedIds = new Set();
  let seenOrders = new Set();

  // ── Station filter ────────────────────────────────────────
  const stationMap = {
    'chai': 'drinks', 'coffee': 'drinks', 'lassi': 'drinks',
    'juice': 'drinks', 'cold drink': 'drinks', 'water': 'drinks',
    'paneer tikka': 'tandoor', 'chicken tikka': 'tandoor',
    'tandoori roti': 'tandoor', 'naan': 'tandoor',
    'dal makhani': 'main', 'butter chicken': 'main',
    'biryani': 'main', 'rice': 'main', 'curry': 'main',
    'gulab jamun': 'dessert', 'kheer': 'dessert', 'ice cream': 'dessert',
  };

  let activeStation = 'all';

  function setStation(station) {
    activeStation = station;
    document.querySelectorAll('.station-tab').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('onclick').includes(`'${station}'`));
    });
    if (window._lastActiveOrders) renderOrders(window._lastActiveOrders);
  }

  function renderOrders(orders) {
    window._lastActiveOrders = orders;
    const filtered = activeStation === 'all' ? orders : orders.filter(order =>
      (order.orderItems || []).some(item =>
        stationMap[(item.name || '').toLowerCase()] === activeStation
      )
    );
    const grid   = document.getElementById('orders-grid');
    const empty  = document.getElementById('empty-state');
    const badge  = document.getElementById('order-count');

    badge.textContent = filtered.length + (filtered.length === 1 ? ' ORDER' : ' ORDERS');

    if (!filtered.length) {
      grid.innerHTML = '';
      empty.classList.add('visible');
      _renderedIds = new Set();
      return;
    }

    empty.classList.remove('visible');

    // Build map of incoming
    const incoming = new Map(filtered.map(o => [String(o.id || o.order_id || o._id), o]));

    // Remove cards no longer in list
    grid.querySelectorAll('.order-card').forEach(card => {
      if (!incoming.has(card.dataset.id)) card.remove();
    });

    // Update existing rendered IDs set
    _renderedIds = new Set([...grid.querySelectorAll('.order-card')].map(c => c.dataset.id));

    // Add / update cards
    filtered.forEach((order, idx) => {
      console.log("FULL ORDER:", order);
      const orderId = order.id || order.order_id || order._id;
      const id     = String(orderId || ('ORD-' + idx));
      const status = (order.status || 'Pending').toLowerCase().replace('prepared', 'done');
      const type   = getOrderType(order);
      // Phase 5.0 — QR integration
      const isQrOrder = order.isQrOrder === true || (order.source || '').toLowerCase() === 'qr';
      const custName  = (order.customerName || order.customer || '').trim();
      let itemsHTML = '';
      if (order.orderItems && order.orderItems.length > 0) {
        itemsHTML = order.orderItems.map(item => {
          const noteHtml = item.note
            ? `<div class="item-note">📝 ${item.note}</div>`
            : '';
          return `<div class="item-row">
            <div class="item-qty">×${item.quantity || item.qty || 1}</div>
            <div class="item-sep"></div>
            <div class="item-name">${item.name || 'Unknown'}${noteHtml}</div>
          </div>`;
        }).join('');
      } else if (order.items) {
        itemsHTML = `<div class="item-row"><div class="item-name">${order.items}</div></div>`;
      } else {
        itemsHTML = `<div style="color:var(--text-dim);font-size:13px;font-family:var(--font-mono)">NO ITEMS</div>`;
      }
      const items = order.orderItems || [];

      const isNew  = !_renderedIds.has(id);
      const isNewOrder = !seenOrders.has(order.id || order.order_id || order._id);

      if (!isNew) {
        // Update existing card status in-place (avoid full re-render flicker)
        const existing = grid.querySelector(`.order-card[data-id="${id}"]`);
        if (existing) {
          existing.className = 'order-card ' + status;
          existing.dataset.status = order.status;
          const sl = existing.querySelector('.card-status span');
          if (sl) sl.textContent = order.status.toUpperCase();
          // Refresh action button to match new status
          const actionWrap = existing.querySelector('.card-action');
          if (actionWrap) actionWrap.innerHTML = buildActionButton(order);
        }
        return;
      }

      // Table / type row — for QR orders always show table label (same cls 'table')
      const tableLabel = type.cls === 'table'
        ? `<div class="card-table"><span class="card-table-icon">🪑</span>${type.label}</div>`
        : '';
      // Phase 5.0 — QR badge + optional customer name row
      const qrBadgeHtml = isQrOrder
        ? `<div class="card-qr-badge">📱 QR ORDER${custName ? ' · ' + custName : ''}</div>`
        : (custName ? `<div class="card-customer">${custName}</div>` : '');

      const card = document.createElement('div');
      card.className   = 'order-card ' + status + ' new-order';
      card.dataset.id  = id;
      card.dataset.status = order.status;
      card.dataset.createdAt = order.created_at || '';
      // Phase 7E.5.1: store tableId on card so KITCHEN_STATUS_UPDATED can target the right session
      const _normTblId = _normalizeTableId(order.table || order.tableNumber || order.tableNo)
                      || String(order.table || order.tableNumber || order.tableNo || '').trim();
      card.dataset.table = _normTblId;
      if (_normTblId) _orderTableCache[id] = _normTblId;
      card.style.animationDelay = (idx * 0.05) + 's';
      const createdAt = card.dataset.createdAt;
      const timeData = getTimeDiff(createdAt);
      let timerCls = '';
      if (timeData.minutes >= kitchenSettings.late) { timerCls = 'danger'; } else if (timeData.minutes >= kitchenSettings.normal) { timerCls = 'warning'; }
      card.innerHTML = `
        <div class="card-accent"></div>
        <div class="card-header">
          <div class="order-id">#${id.slice(-4)}${isNewOrder ? '<span class="new-badge">NEW</span>' : ''}</div>
          <div class="order-meta">
            <div class="order-time">${formatTime(order.created_at || order.createdAt || order.date || Date.now())}</div>
            <div class="order-type ${type.cls}">${type.cls !== 'table' ? type.label : 'DINE-IN'}</div>
            ${createdAt ? `<div class="order-timer ${timerCls}" data-timer>⏱ ${timeData.text}</div>` : ''}
          </div>
        </div>
        ${tableLabel}
        ${qrBadgeHtml}
        <div class="card-items">
          ${itemsHTML}
        </div>
        <div class="card-footer">
          <div class="card-status">
            <div class="status-indicator"></div>
            <span>${order.status.toUpperCase()}</span>
          </div>
          <div class="card-item-count">${items.length} ITEM${items.length !== 1 ? 'S' : ''}</div>
        </div>
        <div class="card-action">${buildActionButton(order)}</div>`;

      grid.appendChild(card);
      _renderedIds.add(id);
      seenOrders.add(order.id || order.order_id || order._id);
    });
  }

  // ── Kitchen settings ──────────────────────────────────────
  // Phase 7F.6: Primary source is tf_restaurant_settings.kitchen
  // Falls back to legacy 'kitchenSettings' key for backward compat.
  function _loadKitchenConfig() {
    try {
      const rs = JSON.parse(localStorage.getItem('tf_restaurant_settings') || 'null');
      if (rs && rs.kitchen) {
        return {
          normal: rs.kitchen.warnMinutes  || 5,
          late:   rs.kitchen.lateMinutes  || 10,
          sound:  rs.kitchen.soundOverdue !== false,
          // expose full config for future KDS consumption
          _full: rs.kitchen,
        };
      }
    } catch (_) {}
    // legacy fallback
    return JSON.parse(localStorage.getItem('kitchenSettings')) || { normal: 5, late: 10, sound: true };
  }

  let kitchenSettings = _loadKitchenConfig();

  function saveSettings() {
    // Persist to both keys so old code keeps working
    localStorage.setItem('kitchenSettings', JSON.stringify({
      normal: kitchenSettings.normal,
      late:   kitchenSettings.late,
      sound:  kitchenSettings.sound,
    }));
    // Also update centralised store if it already exists
    try {
      const rs = JSON.parse(localStorage.getItem('tf_restaurant_settings') || 'null');
      if (rs && rs.kitchen) {
        rs.kitchen.warnMinutes  = kitchenSettings.normal;
        rs.kitchen.lateMinutes  = kitchenSettings.late;
        rs.kitchen.soundOverdue = kitchenSettings.sound;
        localStorage.setItem('tf_restaurant_settings', JSON.stringify(rs));
      }
    } catch (_) {}
  }

  function openSettings() {
    document.getElementById('set-normal').value = kitchenSettings.normal;
    document.getElementById('set-late').value   = kitchenSettings.late;
    document.getElementById('set-sound').checked = kitchenSettings.sound;
    document.getElementById('settings-overlay').classList.add('open');
  }

  function closeSettings() {
    document.getElementById('settings-overlay').classList.remove('open');
  }

  function overlayClick(e) {
    if (e.target === document.getElementById('settings-overlay')) closeSettings();
  }

  function applySettings() {
    const n = parseInt(document.getElementById('set-normal').value, 10);
    const l = parseInt(document.getElementById('set-late').value, 10);
    const s = document.getElementById('set-sound').checked;
    if (isNaN(n) || isNaN(l) || n < 1 || l < 1) return;
    kitchenSettings.normal = n;
    kitchenSettings.late   = l;
    kitchenSettings.sound  = s;
    saveSettings();
    closeSettings();
    const toast = document.getElementById('saved-toast');
    toast.classList.add('visible');
    setTimeout(() => toast.classList.remove('visible'), 2500);
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSettings(); });

  // ── Sound alert ───────────────────────────────────────────
  const audio = new Audio('https://actions.google.com/sounds/v1/alarms/beep_short.ogg');
  const alertSound = new Audio('https://actions.google.com/sounds/v1/alarms/beep_short.ogg');
  let lastOrderCount = 0;
  let loudMode = true;
  let alertedOrders = new Set();

  function toggleLoud() {
    loudMode = !loudMode;
    const btn = document.getElementById('loud-toggle');
    btn.textContent = loudMode ? '🔊 LOUD' : '🔇 MUTED';
    btn.classList.toggle('on', loudMode);
  }

  // ── Fullscreen ────────────────────────────────────────────
  function openFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }
  document.addEventListener('fullscreenchange', () => {
    const btn = document.getElementById('fs-btn');
    if (document.fullscreenElement) {
      btn.textContent = '✕ EXIT FULL';
    } else {
      btn.textContent = '📺 FULLSCREEN';
    }
  });

  // ── Fetch ─────────────────────────────────────────────────
  async function fetchOrders() {
    // Phase 4A: use shared getToken() if auth.js loaded, fallback to direct read
    const token = (typeof getToken === 'function')
      ? getToken()
      : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');
    try {
      const res = await fetch('/api/orders', {
        headers: {
          'Cache-Control': 'no-cache',
          'Authorization': 'Bearer ' + token
        }
      });

      if (!res.ok) throw new Error('HTTP ' + res.status);

      const raw = await res.json();

      // Support { orders: [] } or bare array
      const all = Array.isArray(raw) ? raw : (raw.orders || raw.data || []);

      // 7G.SAVEFIX.3 DEBUG — log what backend returned
      console.log('[KDS DEBUG] fetchOrders — total from backend:', all.length,
        '| statuses:', all.map(o => o.status).join(', ') || 'none',
        '| ids:', all.map(o => (o.order_id || o.id || o._id || '?')).join(', ') || 'none');

      // Kitchen shows all active kitchen states — payment status is irrelevant here.
      // 'Pending'   = order placed, not yet acknowledged by kitchen
      // 'Confirmed' = kitchen acknowledged, preparing not yet started
      // 'Preparing' = actively being cooked
      // 'Prepared' / 'Cancelled' are excluded (done / voided)
      const active = all.filter(o => {
        const s = (o.status || '');
        return s === 'Pending' || s === 'Confirmed' || s === 'Preparing';
      });

      console.log('[KDS DEBUG] active after filter:', active.length);

      active.sort((a, b) => {
        const t1 = new Date(a.created_at);
        const t2 = new Date(b.created_at);
        return t1 - t2; // oldest first — most delayed at top
      });

      setStatus(true);
      if (active.length > lastOrderCount) {
        // ── Phase 6C.1: emit KDS_NEW_ORDER so notify.js handles toast+sound ──
        if (typeof eventBus !== 'undefined') {
          var newest = active[active.length - 1];
          eventBus.emit('KDS_NEW_ORDER', {
            orderId: newest && (newest.id || newest.order_id || newest._id),
            table:   newest && (newest.table || newest.tableNumber || ''),
          });
        }
        // Legacy direct audio path preserved as fallback when notify.js absent
        if (typeof TFSound === 'undefined') {
          if (loudMode) {
            audio.play().catch(() => {});
            setTimeout(() => audio.play().catch(() => {}), 500);
          } else {
            audio.play().catch(() => {});
          }
        }
      }
      lastOrderCount = active.length;
      renderOrders(active);

    } catch (err) {
      console.error('[KDS] fetch error:', err);
      setStatus(false);
      // Phase 6C.1: route fetch errors through event bus
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('SYNC_FAILURE', { reason: 'Could not reach server — ' + err.message });
      } else {
        showError('Could not reach server — ' + err.message);
      }
    }
  }

  // ── Action button builder ─────────────────────────────────
  function buildActionButton(order) {
    const oid = order._id || order.id || order.order_id;
    if (order.status === 'Pending') {
      return `<button class="btn-action btn-start" onclick="updateOrderStatus('${oid}', 'Preparing')">
                ▶ START
              </button>`;
    }
    if (order.status === 'Preparing') {
      return `<button class="btn-action btn-done" onclick="updateOrderStatus('${oid}', 'Prepared')">
                ✔ PREPARED
              </button>`;
    }
    return '';
  }


  // ── Update order status ───────────────────────────────────
  // FIX Phase 6D.1: added res.ok check (fetch does NOT throw on HTTP 4xx/5xx)
  // and full [Broadcast SEND] / [eventBus emit] trace logs.
  async function updateOrderStatus(orderId, status) {
    // Phase 7F.3.4 — Permission check
    if (typeof PermissionEngine !== 'undefined') {
      if (!PermissionEngine.Actions.beforeKitchenAction()) {
        // Re-enable the button that was optimistically disabled
        const _deniedCard = document.querySelector(`.order-card[data-id="${orderId}"]`);
        if (_deniedCard) {
          const _deniedBtn = _deniedCard.querySelector('.btn-action');
          if (_deniedBtn) { _deniedBtn.disabled = false; _deniedBtn.textContent = status === 'Preparing' ? '▶ START' : '✔ PREPARED'; }
        }
        return;
      }
    }

    // Optimistic UI: disable the button immediately
    const card = document.querySelector(`.order-card[data-id="${orderId}"]`);
    if (card) {
      const btn = card.querySelector('.btn-action');
      if (btn) { btn.disabled = true; btn.textContent = '…'; }

      // If marking prepared: flash green for 3s then slide out
      if (status === 'Prepared') {
        card.className = 'order-card prepared';
        const sl = card.querySelector('.card-status span');
        if (sl) sl.textContent = 'PREPARED';
        setTimeout(() => {
          card.style.opacity   = '0';
          card.style.transform = 'scale(0.9)';
          setTimeout(() => card.remove(), 300);
        }, 3000);
      }
    }

    console.log('[eventBus emit][Kitchen] → updateOrderStatus triggered', { orderId, status });

    try {
      const _kToken = (typeof getToken === 'function')
        ? getToken()
        : (localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '');

      const res = await fetch(`/api/orders/${orderId}/status`, {
        method:  'PUT',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': 'Bearer ' + _kToken
        },
        body: JSON.stringify({ status })
      });

      // FIX: fetch() resolves even on HTTP 4xx/5xx — must check res.ok explicitly.
      // Without this, events were emitted even when the API rejected the update.
      if (!res.ok) {
        console.error('[Kitchen] API rejected status update — HTTP', res.status, '— event NOT emitted');
        throw new Error('HTTP ' + res.status);
      }

      console.log('[Kitchen] API accepted status update →', status);

      // Phase 6C.1 + Phase 6D.1: emit lifecycle event so any listener (reports, CRM, etc.) can react.
      // broadcast-sync.js automatically forwards this to dashboard/intelligence via BroadcastChannel.
      if (typeof eventBus !== 'undefined') {
        const evtName = status === 'Prepared' ? 'ORDER_PREPARED' : 'ORDER_UPDATED';
        console.log('[eventBus emit][Kitchen] → emitting [' + evtName + ']', { orderId, status });
        eventBus.emit(evtName, { orderId, status, _source: 'kitchen' });
        console.log('[Broadcast SEND][Kitchen] → BroadcastSync will forward [' + evtName + '] to other tabs via BroadcastChannel');

        // ── Phase 7E.5.1: emit normalized KITCHEN_STATUS_UPDATED ───────────────
        // Map KDS status strings → kitchen lifecycle constants.
        // Resolve tableId from rendered card data attributes so the event is
        // table-aware. table.js + counter.js listen for this event to update
        // their UI without a page refresh.
        const _kStatusMap = { 'Preparing': 'PREPARING', 'Prepared': 'READY' };
        const _kStatus    = _kStatusMap[status] || 'NEW';

        // Phase 7E.5.1: try DOM card first, then _orderTableCache fallback
        // (card may be removed from DOM after fetchOrders() filters out "Prepared" orders)
        let _kTableId = null;
        const _kCard  = document.querySelector(`.order-card[data-id="${orderId}"]`);
        if (_kCard && _kCard.dataset.table) {
          _kTableId = _normalizeTableId(_kCard.dataset.table) || _kCard.dataset.table;
        }
        if (!_kTableId) _kTableId = _orderTableCache[String(orderId)] || null;
        // Also update TableSessionManager directly if available (same tab scenario)
        if (_kTableId && typeof TableSessionManager !== 'undefined' && TableSessionManager.setKitchenStatus) {
          TableSessionManager.setKitchenStatus(_kTableId, _kStatus, orderId);
        }

        const _kPayload = { orderId, kitchenStatus: _kStatus, tableId: _kTableId, _source: 'kitchen' };
        console.log('[eventBus emit][Kitchen] → emitting [KITCHEN_STATUS_UPDATED]', _kPayload);
        eventBus.emit('KITCHEN_STATUS_UPDATED', _kPayload);
        // BroadcastSync wires KITCHEN_STATUS_UPDATED to other tabs automatically
        // (added to SYNCED_EVENTS in broadcast-sync.js patch for Phase 7E.5.1)

        // ── Phase 7E.5.3: emit targeted kitchen action push events ─────────────
        // KITCHEN_PREPARING → counter toast ("cooking started") + table card state
        // KITCHEN_READY     → counter toast ("ready for service") + table READY badge
        // These are separate from KITCHEN_STATUS_UPDATED so counter.js / table.js
        // can show contextual, user-facing messaging without re-parsing kitchenStatus.
        // Dedup: kitchen.js is the single emitter — no loop risk since broadcast-sync.js
        // loop-prevention (tabId _origin check) prevents echo rebroadcast.
        if (status === 'Preparing') {
          const _prepPayload = { orderId, tableId: _kTableId, _source: 'kitchen' };
          console.log('[eventBus emit][Kitchen][7E.5.3] → KITCHEN_PREPARING', _prepPayload);
          eventBus.emit('KITCHEN_PREPARING', _prepPayload);
        } else if (status === 'Prepared') {
          const _readyPayload = { orderId, tableId: _kTableId, _source: 'kitchen' };
          console.log('[eventBus emit][Kitchen][7E.5.3] → KITCHEN_READY', _readyPayload);
          eventBus.emit('KITCHEN_READY', _readyPayload);
        }
        // ── End Phase 7E.5.3 ───────────────────────────────────────────────────
      } else {
        console.warn('[Kitchen] eventBus not found — event NOT emitted. Is eventbus.js loaded?');
      }

      fetchOrders();
    } catch (err) {
      console.error('[KDS] updateOrderStatus error:', err);
      // Phase 6C.1: emit SYNC_FAILURE so notify.js surfaces error toast
      if (typeof eventBus !== 'undefined') {
        eventBus.emit('SYNC_FAILURE', { reason: 'Could not update order — ' + err.message });
      } else {
        showError('Could not update order — ' + err.message);
      }
      fetchOrders();
    }
  }

  // ── Bootstrap ─────────────────────────────────────────────
  fetchOrders();
  setInterval(() => { fetchOrders(); }, 5000);

  // ── Phase 6D.1: BroadcastSync inbound listeners ───────────
  // When dashboard or another panel emits an order lifecycle event,
  // BroadcastChannel delivers it here. We trigger an immediate re-fetch
  // so the kitchen grid updates within milliseconds — no poll wait.
  //
  // Loop-safe: broadcast-sync.js already prevents rebroadcast of inbound
  // messages, so fetchOrders() below won't cause another broadcast.
  (function _attachRealtimeListeners() {
    if (typeof eventBus === 'undefined') {
      console.warn('[RealtimeSync][Kitchen] eventBus not found — realtime inbound disabled.');
      return;
    }

    // Events that should trigger an immediate kitchen re-fetch
    var KITCHEN_REACT_EVENTS = [
      'ORDER_CREATED',    // new order landed → show it immediately
      'ORDER_UPDATED',    // order edited → refresh items/table
      'ORDER_CANCELLED',  // cancelled → remove from grid immediately
      'CONFIG_UPDATED',   // settings changed (thresholds etc.) → re-fetch + re-render
    ];

    KITCHEN_REACT_EVENTS.forEach(function (evtName) {
      eventBus.on(evtName, function (payload) {
        console.log('[RealtimeSync][Kitchen] ← inbound [' + evtName + '] — triggering immediate re-fetch', payload);
        // Reload settings so threshold changes take effect instantly
        if (evtName === 'CONFIG_UPDATED') {
          kitchenSettings = _loadKitchenConfig();
          console.log('[Kitchen] Settings reloaded from store:', kitchenSettings);
        }
        _kitchenRealtimeFetch();
      });
    });

    // ORDER_PREPARED: kitchen itself emits this (via updateOrderStatus below),
    // and other panels (dashboard) will receive it via BroadcastChannel.
    // We also listen here for the case where dashboard marks an order Prepared
    // through its own UI, which should immediately remove the card from kitchen.
    eventBus.on('ORDER_PREPARED', function (payload) {
      console.log('[RealtimeSync][Kitchen] ← inbound [ORDER_PREPARED] — removing card + re-fetch', payload);
      // Optimistically remove the card before the fetch arrives
      if (payload && payload.orderId) {
        var card = document.querySelector('.order-card[data-id="' + payload.orderId + '"]');
        if (card) {
          card.className = 'order-card prepared';
          var sl = card.querySelector('.card-status span');
          if (sl) sl.textContent = 'PREPARED';
          setTimeout(function () {
            card.style.opacity = '0';
            card.style.transform = 'scale(0.9)';
            setTimeout(function () { card.remove(); }, 300);
          }, 1200);
        }
      }
      _kitchenRealtimeFetch();
    });

    console.log('[RealtimeSync][Kitchen] ✅ Inbound event listeners attached. Realtime sync active.');
  })();

  // ── Debounced realtime fetch (avoids burst re-fetch) ──────
  var _kitchenRTFetchTimer = null;
  function _kitchenRealtimeFetch() {
    if (_kitchenRTFetchTimer) return; // already pending
    _kitchenRTFetchTimer = setTimeout(function () {
      _kitchenRTFetchTimer = null;
      fetchOrders();
    }, 300);
  }

  // ── Live timer tick (every second, no re-fetch) ───────────
  setInterval(() => {
    document.querySelectorAll('.order-card').forEach(card => {
      const el = card.querySelector('[data-timer]');
      if (!el) return;
      const timeData = getTimeDiff(card.dataset.createdAt);
      const oid = card.dataset.id;

      // ── Delay alarms ──
      if (timeData.minutes >= kitchenSettings.late && !alertedOrders.has(oid + '_high')) {
        // Phase 6C.1: emit KDS_ORDER_LATE — notify.js handles toast + sound
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('KDS_ORDER_LATE', { orderId: oid, minutes: timeData.minutes });
          // Phase 7E.5.3: also emit KITCHEN_DELAY_ALERT with table context for counter/table UI
          const _delayCard = document.querySelector(`.order-card[data-id="${oid}"]`);
          const _delayTableId = (_delayCard && _delayCard.dataset.table)
            ? (_normalizeTableId(_delayCard.dataset.table) || _delayCard.dataset.table)
            : (_orderTableCache[String(oid)] || null);
          eventBus.emit('KITCHEN_DELAY_ALERT', { orderId: oid, tableId: _delayTableId, minutes: timeData.minutes, severity: 'high', _source: 'kitchen' });
        } else if (kitchenSettings.sound) {
          // Legacy fallback when notify.js not loaded
          alertSound.play().catch(() => {}); setTimeout(() => alertSound.play().catch(() => {}), 300);
        }
        alertedOrders.add(oid + '_high');
      } else if (timeData.minutes >= kitchenSettings.normal && !alertedOrders.has(oid)) {
        if (typeof eventBus !== 'undefined') {
          eventBus.emit('KDS_ORDER_LATE', { orderId: oid, minutes: timeData.minutes });
          // Phase 7E.5.3: emit KITCHEN_DELAY_ALERT (warning severity)
          const _delayCard2 = document.querySelector(`.order-card[data-id="${oid}"]`);
          const _delayTableId2 = (_delayCard2 && _delayCard2.dataset.table)
            ? (_normalizeTableId(_delayCard2.dataset.table) || _delayCard2.dataset.table)
            : (_orderTableCache[String(oid)] || null);
          eventBus.emit('KITCHEN_DELAY_ALERT', { orderId: oid, tableId: _delayTableId2, minutes: timeData.minutes, severity: 'warning', _source: 'kitchen' });
        } else if (kitchenSettings.sound) {
          alertSound.play().catch(() => {});
        }
        alertedOrders.add(oid);
      }
      let timerCls = '';
      if (timeData.minutes >= kitchenSettings.late) { timerCls = 'danger'; } else if (timeData.minutes >= kitchenSettings.normal) { timerCls = 'warning'; }
      el.textContent = '⏱ ' + timeData.text;
      el.className = 'order-timer' + (timerCls ? ' ' + timerCls : '');
    });
  }, 1000);