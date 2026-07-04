// ══════════════════════════════════════════════════════
// CONFIG
// ══════════════════════════════════════════════════════
// API base URL — uses shared/auth.js TF_API_BASE when available, computes directly as fallback.
// This makes superadmin.js resilient even if auth.js fails to load or loads late.
const API = (typeof tfApiBase === 'function')
  ? tfApiBase()
  : ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? 'http://localhost:3000'
      : window.location.origin);
// ── AUTH HELPER FALLBACKS ───────────────────────────────────────────────────
// If shared/auth.js failed to load, define minimal local versions so this
// file never crashes on startup. When auth.js IS loaded these are never called
// because the shared versions are already in global scope.
if (typeof getSaToken    === 'undefined') window.getSaToken    = function() { return localStorage.getItem('sa_token') || localStorage.getItem('superadmin_token') || null; };
if (typeof getToken      === 'undefined') window.getToken      = function() { return localStorage.getItem('tf_token') || localStorage.getItem('authToken') || localStorage.getItem('token') || ''; };
if (typeof getRole       === 'undefined') window.getRole       = function() { try { return localStorage.getItem('role') || (JSON.parse(localStorage.getItem('tf_user')||'null')||{}).role || ''; } catch(e){ return ''; } };
if (typeof redirectByRole=== 'undefined') window.redirectByRole= function(role) { var b='..'; if(role==='superadmin'||role==='platform_admin'||role==='platform_staff') location.href=b+'/superadmin/superadmin.html'; else if(role==='staff') location.href=b+'/dashboard/dashboard.html'; else location.href=b+'/services/services.html'; };
// 7F.1G.2 — saveSaSession fallback must persist platform scope so all modules
// that read tf_runtime_scope get the correct value even without auth.js.
if (typeof saveSaSession === 'undefined') window.saveSaSession = function(token, email) {
  localStorage.setItem('sa_token', token);
  localStorage.setItem('superadmin_token', token);
  if (email) localStorage.setItem('sa_admin_email', email);
  // 7F.1G.4 — mark session as platform-scoped (mirrors auth.js saveSaSession)
  localStorage.setItem('tf_runtime_scope', 'platform');
};
// 7F.1G.2 — clearSaSession fallback must clear scope to prevent stale platform state.
if (typeof clearSaSession=== 'undefined') window.clearSaSession= function() {
  localStorage.removeItem('sa_token');
  localStorage.removeItem('superadmin_token');
  localStorage.removeItem('sa_admin_email');
  // 7F.1G.4 — clear platform scope marker to prevent scope leakage after logout
  localStorage.removeItem('tf_runtime_scope');
};
if (typeof saAuthHeaders === 'undefined') window.saAuthHeaders = function() { return { 'Content-Type':'application/json', 'Authorization':'Bearer '+(getSaToken()||'') }; };
// ── END AUTH HELPER FALLBACKS ───────────────────────────────────────────────

// Superadmin token — read via shared getSaToken() helper, kept in local var for compatibility.
let saToken  = getSaToken();
let allRestaurants = [];

// ══════════════════════════════════════════════════════
// ROLE GUARD — show login screen if no superadmin session.
//
// FIX: The previous guard checked for a regular tf_token and called
// redirectByRole() when the role was not 'superadmin'.  This caused
// an immediate redirect to dashboard whenever a restaurant/admin user
// had a tf_token sitting in localStorage and then navigated to
// /superadmin — even before they had a chance to enter superadmin
// credentials.
//
// Correct behaviour: the superadmin page is a completely separate
// auth domain.  A regular tf_token / role from another session is
// irrelevant here.  If sa_token is absent we simply let the login
// screen show (the default HTML state) — we never redirect away.
// ══════════════════════════════════════════════════════
(function roleGuard() {
  // 7F.1G.2 — Platform Auth Isolation.
  // The superadmin panel is a PLATFORM runtime — completely separate from the
  // restaurant POS runtime. Regular tf_token / POS role from a restaurant session
  // must NEVER grant access here, even if a restaurant admin role is present.
  //
  // Guard logic:
  //   saToken present  → already authenticated as platform superadmin, showApp() will run in init().
  //   saToken absent   → login screen is visible by default in the HTML — do nothing.
  //   tf_token present → restaurant session present BUT must not leak into platform runtime.
  //
  // 7F.1G.8 — Isolation Stability Pass:
  //   On every load of the superadmin panel, actively clean up any restaurant-scoped
  //   keys that should not coexist with the platform runtime. We do NOT clear the
  //   restaurant tf_token or user (a legitimate restaurant admin may be logged in
  //   on the same browser in another tab) — but we ensure the tf_runtime_scope is
  //   correctly set to 'platform' for this page context.
  //
  // Contamination sources we guard against:
  //   1. Stale 'restaurant' runtime scope from a previous POS login
  //   2. tf_permissions from a restaurant role that might bleed into platform checks
  //   3. tf_restaurant_ctx/tf_restaurant_id left over from a POS session

  const storedScope = localStorage.getItem('tf_runtime_scope');
  const tfToken     = localStorage.getItem('tf_token') || localStorage.getItem('authToken') || '';
  const tfRole      = localStorage.getItem('role') || '';
  const saTokenLive = !!(localStorage.getItem('sa_token') || localStorage.getItem('superadmin_token'));

  if (storedScope === 'restaurant') {
    // A restaurant session is in localStorage.  If the superadmin sa_token is also
    // present, the scope should be 'platform' (platform takes precedence on this page).
    if (saTokenLive) {
      try { localStorage.setItem('tf_runtime_scope', 'platform'); } catch (_) {}
      console.info('[SuperAdmin 7F.1G.8] Restaurant scope overridden to platform — sa_token present.');
    } else {
      // No sa_token yet — user is at the platform login screen.  Leave scope alone;
      // saveSaSession() will set it to 'platform' on successful login.
      console.info('[SuperAdmin 7F.1G.2] Restaurant session detected — platform login required.');
    }
  }

  // 7F.1G.8 — If a restaurant role is in tf_role/tf_permissions and there is no
  // saToken, purge any stale tf_permissions to prevent them from being read by
  // platform UI code.  We do NOT clear tf_token or the user object so the
  // restaurant session survives in other tabs.
  if (!saTokenLive && tfRole && tfRole !== 'superadmin' && tfRole !== 'platform_admin' && tfRole !== 'platform_staff') {
    // Restaurant role present without platform auth — clear permissions cache so
    // the platform UI always starts from a clean permission slate.
    try { localStorage.removeItem('tf_permissions'); } catch (_) {}
    console.info('[SuperAdmin 7F.1G.8] Cleared stale restaurant permissions cache on platform page load.');
  }
})();

// ══════════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════════
(function init() {
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && document.getElementById('loginScreen').style.display !== 'none') saLogin();
  });
  if (saToken) {
    showApp();
  }
})();

// ══════════════════════════════════════════════════════
// LOGIN
// ══════════════════════════════════════════════════════
async function saLogin() {
  const email    = document.getElementById('sa-email').value.trim();
  const password = document.getElementById('sa-password').value;
  const btn      = document.getElementById('sa-login-btn');
  const err      = document.getElementById('sa-login-err');

  err.classList.remove('show');
  if (!email || !password) { showLoginErr('Please enter email and password.'); return; }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Authenticating…';

  try {
    const res = await fetch(`${API}/superadmin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Invalid credentials');

    saToken = data.token;
    // Persist superadmin session via shared helper (saves sa_token + superadmin_token)
    saveSaSession(saToken, data.admin && data.admin.email);
    showApp();
  } catch (e) {
    showLoginErr(e.message);
    btn.disabled = false;
    btn.innerHTML = 'Access Control Panel →';
  }
}

function showLoginErr(msg) {
  const el = document.getElementById('sa-login-err');
  el.textContent = msg;
  el.classList.add('show');
}

// ══════════════════════════════════════════════════════
// APP SHELL
// ══════════════════════════════════════════════════════
function showApp() {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('app').style.display = 'block';
  const email = localStorage.getItem('sa_admin_email') || 'admin@tableflow.com';
  document.getElementById('sb-admin-email').textContent = email;
  // 7F.1G.2 — ensure platform scope is set for this session
  if (typeof saveSaSession === 'function') {
    // saveSaSession already sets tf_runtime_scope = 'platform' (Phase 7F.1G)
    // Re-affirm here in case auth.js was not loaded or loaded out of order.
    try { localStorage.setItem('tf_runtime_scope', 'platform'); } catch (_) {}
  }
  loadData();
}

function logout() {
  // Clear superadmin session via shared helper
  clearSaSession(); // also clears tf_runtime_scope (Phase 7F.1G)
  saToken = null;
  document.getElementById('loginScreen').style.display = 'flex';
  document.getElementById('app').style.display = 'none';
}

// ══════════════════════════════════════════════════════
// NAVIGATION
// ══════════════════════════════════════════════════════
const TAB_META = {
  overview:    { title: 'Platform Overview',   sub: 'All restaurants and platform health at a glance' },
  restaurants: { title: 'Restaurant Accounts', sub: 'Manage, suspend, and configure restaurant users' },
  create:      { title: 'Create Restaurant',   sub: 'Onboard a new restaurant to TableFlow' },
  analytics:   { title: 'Client Analytics',    sub: 'Orders, revenue, and trends across all restaurants' },
  users:       { title: 'POS Users',           sub: 'Create and manage admin / staff login accounts' }, // ▶ NEW
};

function switchTab(name) {
  document.querySelectorAll('.tab-view').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.sb-item').forEach(el => el.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  document.getElementById('nav-' + name).classList.add('active');
  document.getElementById('page-title').textContent = TAB_META[name].title;
  document.getElementById('page-sub').textContent   = TAB_META[name].sub;
  if (name === 'analytics') loadAnalytics();
}

// ══════════════════════════════════════════════════════
// LOAD DATA
// ══════════════════════════════════════════════════════
async function loadData() {
  try {
    const res = await apiGet('/admin/restaurants');
    if (!res.ok) { if (res.status === 401) { logout(); return; } throw new Error('Failed to load'); }
    const data = await res.json();
    allRestaurants = data.restaurants || [];
    renderStats(data.stats || {});
    renderRecentTable(allRestaurants.slice(0, 5));
    renderFullTable(allRestaurants);
  } catch (e) {
    toast('Failed to load data: ' + e.message, 'error');
    document.getElementById('recent-table-wrap').innerHTML = `<div class="empty"><div class="empty-icon">⚠️</div><div class="empty-text">${e.message}</div></div>`;
  }
}

function renderStats(s) {
  document.getElementById('s-total').textContent     = s.total     ?? '—';
  document.getElementById('s-active').textContent    = s.active    ?? '—';
  document.getElementById('s-trial').textContent     = s.trial     ?? '—';
  document.getElementById('s-suspended').textContent = s.suspended ?? '—';
  document.getElementById('s-setup').textContent     = s.setup_done ?? '—';
}

// ══════════════════════════════════════════════════════
// TABLE RENDERING
// ══════════════════════════════════════════════════════
function buildTableHTML(rows) {
  if (!rows.length) return `<div class="empty"><div class="empty-icon">🏪</div><div class="empty-text">No restaurants found</div></div>`;
  return `<table>
    <thead><tr>
      <th>Restaurant</th><th>Email</th><th>ID</th><th>Admin User ID</th><th>Plan</th>
      <th>Status</th><th>Expiry</th><th>Setup</th><th>Payments</th><th>Actions</th>
    </tr></thead>
    <tbody>${rows.map(r => `
      <tr>
        <td>
          <div><strong>${escHtml(r.restaurant_name || '—')}</strong></div>
          <div style="font-size:11px;color:var(--ink3);margin-top:2px;font-family:var(--font-mono);">${r.created_at ? 'Joined ' + new Date(r.created_at).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}) : ''}</div>
        </td>
        <td style="color:var(--ink3);">${escHtml(r.email)}</td>
        <td><span class="mono">${escHtml(r.restaurant_id)}</span></td>
        <td>
          ${(r.admin_user_id || r.userId || r.user_id)
            ? `<span style="display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:100px;font-size:11px;font-weight:700;font-family:var(--font-mono);background:linear-gradient(135deg,#f3effd,#ede9fd);color:#6d28d9;border:1px solid rgba(109,40,217,0.2);">
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                ${escHtml(r.admin_user_id || r.userId || r.user_id)}
              </span>`
            : `<span style="display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border-radius:100px;font-size:11px;font-weight:600;background:var(--bg3);color:var(--ink3);border:1px solid var(--bg3);">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
                Not Assigned
              </span>`}
        </td>
        <td><span class="badge badge-plan">${escHtml(r.plan || 'trial')}</span></td>
        <td>${statusBadge(r.account_status)}</td>
        <td>
          ${r.subscriptionStatus === 'expired'
            ? `<span class="badge" style="background:rgba(239,68,68,0.12);color:#dc2626;border:1px solid rgba(239,68,68,0.3);">Expired</span>`
            : r.expiryDate
              ? `<span style="font-size:11px;color:${new Date(r.expiryDate) < new Date() ? '#dc2626' : 'var(--ink3)'};">${new Date(r.expiryDate).toLocaleDateString('en-IN', {day:'2-digit',month:'short',year:'numeric'})}</span>`
              : `<span style="font-size:11px;color:var(--ink3);opacity:0.5;">—</span>`
          }
        </td>
        <td><span class="badge ${r.setup_complete ? 'badge-done' : 'badge-pending'}">${r.setup_complete ? 'Done' : 'Pending'}</span></td>
        <td>${r.onlinePaymentsEnabled
          ? `<span class="payment-configured-badge">Online</span>`
          : `<span style="font-size:11px;color:var(--ink3);opacity:0.5;">—</span>`}
        </td>
        <td>
          <div class="actions-bar">
            <button class="btn btn-action-edit btn-sm" onclick='openEdit(${JSON.stringify(r)})' title="Edit restaurant">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              Edit
            </button>
            ${r.account_status === 'suspended'
              ? `<button class="btn btn-action-activate btn-sm" onclick="quickStatus('${escHtml(r.restaurant_id)}','active')" title="Activate restaurant">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                  Activate
                </button>`
              : `<button class="btn btn-action-suspend btn-sm" onclick="confirmSuspend('${escHtml(r.restaurant_id)}','${escHtml(r.restaurant_name)}')" title="Suspend restaurant">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>
                  Suspend
                </button>`}
            <button class="btn btn-action-reset btn-sm" onclick="openReset('${escHtml(r.restaurant_id)}','${escHtml(r.restaurant_name)}')" title="Reset password">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              Reset PW
            </button>
            <button class="btn btn-action-settings btn-sm" onclick="viewSettings('${escHtml(r.restaurant_id)}','${escHtml(r.restaurant_name)}')" title="View settings">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              Settings
            </button>
            <button class="btn btn-sm" style="background:linear-gradient(135deg,#f3effd,#ede9fd);color:#6d28d9;border:1px solid rgba(109,40,217,0.22);font-size:12px;" onclick="openManageUsers('${escHtml(r.restaurant_id)}','${escHtml(r.restaurant_name)}')" title="Manage POS users">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
              Users
            </button>
          </div>
        </td>
      </tr>`).join('')}
    </tbody>
  </table>`;
}

function renderRecentTable(rows) {
  document.getElementById('recent-table-wrap').innerHTML = buildTableHTML(rows);
}

function renderFullTable(rows) {
  document.getElementById('restaurants-table-wrap').innerHTML = buildTableHTML(rows);
}

function filterRestaurants() {
  const q = document.getElementById('search-input').value.toLowerCase();
  const filtered = allRestaurants.filter(r =>
    r.restaurant_name?.toLowerCase().includes(q) ||
    r.email?.toLowerCase().includes(q) ||
    r.restaurant_id?.toLowerCase().includes(q)
  );
  renderFullTable(filtered);
}

function statusBadge(s) {
  const cls = { active: 'badge-active', suspended: 'badge-suspended', trial: 'badge-trial' }[s] || 'badge-pending';
  return `<span class="badge ${cls}">${s || 'unknown'}</span>`;
}

// ══════════════════════════════════════════════════════
// PAYMENT CONFIG — TOGGLE HELPER
// ══════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════
// PRINTER DROPDOWNS — populate via QZ Tray
// ══════════════════════════════════════════════════════
async function loadPrinterDropdowns(savedKitchen = '', savedBill = '') {
  const kitchenSel = document.getElementById('edit-kitchen-printer');
  const billSel    = document.getElementById('edit-bill-printer');
  if (!kitchenSel || !billSel) return;

  // If QZ is not available (superadmin machine has no QZ Tray), show graceful message
  if (typeof qz === 'undefined') {
    [kitchenSel, billSel].forEach(sel => {
      sel.innerHTML = '<option value="">QZ Tray not detected on this machine</option>';
    });
    return;
  }

  // Show loading state
  [kitchenSel, billSel].forEach(sel => {
    sel.innerHTML = '<option value="">Loading printers…</option>';
    sel.disabled  = true;
  });

  try {
    qz.security.setCertificatePromise(resolve => resolve());
    qz.security.setSignaturePromise(() => resolve => resolve());

    if (!qz.websocket.isActive()) {
      await qz.websocket.connect();
    }

    const printers = await qz.printers.find();

    [kitchenSel, billSel].forEach((sel, i) => {
      const saved = i === 0 ? savedKitchen : savedBill;
      sel.innerHTML = '<option value="">— select printer —</option>';
      printers.forEach(p => {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        if (p === saved) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.disabled = false;
    });

  } catch (err) {
    console.warn('[loadPrinterDropdowns] QZ error:', err);
    [kitchenSel, billSel].forEach(sel => {
      sel.innerHTML = '<option value="">Could not load — is QZ Tray running?</option>';
      sel.disabled  = false;
    });
  }
}

function togglePaymentFields(prefix) {
  const enabled = document.getElementById(prefix + '-pay-enabled').checked;
  const fields  = document.getElementById(prefix + '-pay-fields');
  const label   = document.getElementById(prefix + '-pay-label');
  fields.style.display = enabled ? 'grid' : 'none';
  label.textContent    = enabled ? 'Enabled' : 'Disabled';
  label.style.color    = enabled ? 'var(--amber)' : '';
  if (prefix === 'edit') updateModeBadge();
  // Sync automation method sub-fields
  if (enabled) toggleAutomationMethod(prefix);
}

// Shows/hides WhatsApp webhook URL field and adjusts Razorpay credential requirements
// based on the selected automation method radio.
function toggleAutomationMethod(prefix) {
  const selected = document.querySelector(`input[name="${prefix}-automation-method"]:checked`)?.value || 'razorpay_qr';
  const waGroup   = document.getElementById(prefix + '-wa-webhook-group');
  const rzpGroup  = document.getElementById(prefix + '-rzp-creds-group');
  const rzpKeyEl  = document.getElementById(prefix + '-rzp-key-id');

  if (waGroup)  waGroup.style.display  = selected === 'whatsapp_link' ? '' : 'none';
  // Razorpay creds remain visible in both modes (they're shared/reused), but Key ID
  // asterisk is only required for QR mode. We update the placeholder to clarify.
  if (rzpKeyEl) {
    if (selected === 'whatsapp_link') {
      rzpKeyEl.placeholder = 'rzp_test_xxx… (used by n8n to generate payment links)';
    } else {
      rzpKeyEl.placeholder = 'rzp_test_xxxxxxxxxxxx or rzp_live_xxxxxxxxxxxx';
    }
  }
}

function updateModeBadge() {
  const mode  = document.getElementById('edit-rzp-mode')?.value || 'test';
  const badge = document.getElementById('edit-mode-badge');
  if (!badge) return;
  badge.textContent = mode.toUpperCase();
  badge.className   = 'payment-mode-badge ' + mode;
}

// ══════════════════════════════════════════════════════
// CREATE RESTAURANT
// ══════════════════════════════════════════════════════
async function createRestaurant() {
  const name     = document.getElementById('c-name').value.trim();
  const email    = document.getElementById('c-email').value.trim();
  const password = document.getElementById('c-password').value.trim();
  const plan     = document.getElementById('c-plan').value;
  const status   = document.getElementById('c-status').value;
  // Phase 6A.1: subscription fields
  const expiryDate = document.getElementById('c-expiry-date')?.value || null;
  const maxUsers   = parseInt(document.getElementById('c-max-users')?.value, 10) || 0;
  const btn      = document.getElementById('create-btn');
  const result   = document.getElementById('create-result');

  if (!name || !email || !password) { toast('Name, email and password are required.', 'error'); return; }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Creating…';
  result.style.display = 'none';

  const webhooks = {
    confirm:  document.getElementById('c-wh-confirm').value.trim(),
    prepare:  document.getElementById('c-wh-prepare').value.trim(),
    markPaid: document.getElementById('c-wh-markpaid').value.trim(),
    cancel:   document.getElementById('c-wh-cancel').value.trim(),
  };

  // Phase 3: Razorpay payment config — validate based on selected automation method
  const payEnabled       = document.getElementById('c-pay-enabled').checked;
  const automationMethod = document.querySelector('input[name="c-automation-method"]:checked')?.value || 'razorpay_qr';
  if (payEnabled) {
    const rzpKeyId = document.getElementById('c-rzp-key-id').value.trim();
    const rzpSec   = document.getElementById('c-rzp-key-secret').value.trim();
    const waUrl    = document.getElementById('c-wa-webhook').value.trim();
    if (automationMethod === 'razorpay_qr' && (!rzpKeyId || !rzpSec)) {
      toast('Razorpay Key ID and Key Secret are required for Razorpay QR mode.', 'error');
      btn.disabled = false; btn.innerHTML = '🍽 Create Restaurant'; return;
    }
    if (automationMethod === 'whatsapp_link' && !waUrl) {
      toast('Payment Link Webhook URL is required for WhatsApp Link mode.', 'error');
      btn.disabled = false; btn.innerHTML = '🍽 Create Restaurant'; return;
    }
  }

  try {
    const res = await apiPost('/admin/create-restaurant', { restaurant_name: name, email, password, plan, account_status: status, subscriptionStatus: status, expiryDate, maxUsers, webhooks });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to create');

    // Save payment config separately (after restaurant exists in DB)
    if (payEnabled) {
      try {
        await apiPatch(`/admin/restaurant/${data.restaurant_id}/payment-config`, {
          onlinePaymentsEnabled:  true,
          onlineAutomationMethod: automationMethod,
          whatsappPaymentWebhook: document.getElementById('c-wa-webhook').value.trim(),
          razorpayKeyId:          document.getElementById('c-rzp-key-id').value.trim(),
          razorpayKeySecret:      document.getElementById('c-rzp-key-secret').value.trim(),
          razorpayWebhookSecret:  document.getElementById('c-rzp-webhook-secret').value.trim(),
          paymentMode:            document.getElementById('c-rzp-mode').value,
        });
      } catch (_) { toast('Restaurant created but payment config save failed — edit to retry.', 'info'); }
    }

    result.style.display = 'block';
    result.innerHTML = `
      <div style="background:var(--green-light);border:1px solid rgba(30,127,78,0.3);border-radius:var(--radius-sm);padding:16px;">
        <div style="font-weight:700;color:var(--green);margin-bottom:8px;">✅ Restaurant Created!</div>
        <div style="font-size:13px;color:var(--ink3);display:grid;gap:6px;">
          <div><strong>Name:</strong> ${escHtml(data.restaurant_name)}</div>
          <div><strong>Email:</strong> ${escHtml(data.email)}</div>
          <div><strong>Restaurant ID:</strong> <span class="mono">${escHtml(data.restaurant_id)}</span></div>
          <div><strong>Plan:</strong> ${escHtml(data.plan)}</div>
          <div><strong>Status:</strong> ${escHtml(data.account_status)}</div>
          <div style="margin-top:4px;padding:10px;background:rgba(30,127,78,0.08);border-radius:6px;font-family:var(--font-mono);font-size:12px;">
            Login URL: ${window.location.origin}/login<br>
            Email: ${escHtml(data.email)}<br>
            Password: ${escHtml(password)}
          </div>
        </div>
      </div>`;

    toast('Restaurant created: ' + data.restaurant_id, 'success');
    clearCreateForm();
    await loadData();
  } catch (e) {
    toast(e.message, 'error');
  }

  btn.disabled = false;
  btn.innerHTML = '🍽 Create Restaurant';
}

function clearCreateForm() {
  ['c-name','c-email','c-password','c-wh-confirm','c-wh-prepare','c-wh-markpaid','c-wh-cancel',
   'c-rzp-key-id','c-rzp-key-secret','c-rzp-webhook-secret','c-wa-webhook',
   'c-expiry-date']  // Phase 6A.1
    .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  document.getElementById('c-plan').value   = 'trial';
  document.getElementById('c-status').value = 'trial';
  // Phase 6A.1: reset subscription fields
  const cMaxUsers = document.getElementById('c-max-users');
  if (cMaxUsers) cMaxUsers.value = '0';
  document.getElementById('c-rzp-mode').value = 'test';
  document.getElementById('c-pay-enabled').checked = false;
  // Reset automation method radio to default
  const qrRadio = document.querySelector('input[name="c-automation-method"][value="razorpay_qr"]');
  if (qrRadio) qrRadio.checked = true;
  togglePaymentFields('c');
  document.getElementById('create-result').style.display = 'none';
}

// ══════════════════════════════════════════════════════
// EDIT MODAL
// ══════════════════════════════════════════════════════
async function openEdit(r) {
  document.getElementById('edit-rid').value    = r.restaurant_id;
  document.getElementById('edit-name').value   = r.restaurant_name || '';
  document.getElementById('edit-plan').value   = r.plan || 'trial';
  document.getElementById('edit-status').value = r.account_status || 'trial';
  // Phase 6A.1: subscription fields
  document.getElementById('edit-sub-status').value  = r.subscriptionStatus || r.account_status || 'trial';
  document.getElementById('edit-expiry-date').value  = r.expiryDate ? r.expiryDate.substring(0, 10) : '';
  document.getElementById('edit-max-users').value    = r.maxUsers !== undefined ? r.maxUsers : 0;
  // Clear webhook fields while loading
  ['edit-wh-confirm','edit-wh-prepare','edit-wh-markpaid','edit-wh-cancel'].forEach(id => document.getElementById(id).value = '');
  // Reset payment fields
  document.getElementById('edit-pay-enabled').checked = false;
  document.getElementById('edit-rzp-key-id').value    = '';
  document.getElementById('edit-rzp-key-secret').value = '';
  document.getElementById('edit-rzp-webhook-secret').value = '';
  document.getElementById('edit-rzp-mode').value = 'test';
  document.getElementById('edit-pay-configured-badge').style.display = 'none';
  // Reset auto print toggle
  document.getElementById('edit-autoprint-enabled').checked = false;
  document.getElementById('edit-autoprint-label').textContent = 'Off';
  // Reset printer dropdowns
  ['edit-kitchen-printer','edit-bill-printer'].forEach(id => {
    const sel = document.getElementById(id);
    if (sel) { sel.innerHTML = '<option value="">— select printer —</option>'; }
  });
  // Reset automation method radio to default
  const defaultRadio = document.querySelector('input[name="edit-automation-method"][value="razorpay_qr"]');
  if (defaultRadio) defaultRadio.checked = true;
  const editWaWebhook = document.getElementById('edit-wa-webhook');
  if (editWaWebhook) editWaWebhook.value = '';
  togglePaymentFields('edit');
  openModal('modal-edit');

  // Phase 2: fetch existing webhook settings and populate fields
  try {
    const res = await apiGet(`/admin/restaurant/${r.restaurant_id}/settings`);
    if (res.ok) {
      const data = await res.json();
      const wh = (data.settings && data.settings.webhooks) || {};
      document.getElementById('edit-wh-confirm').value  = wh.confirm  || '';
      document.getElementById('edit-wh-prepare').value  = wh.prepare  || '';
      document.getElementById('edit-wh-markpaid').value = wh.markPaid || '';
      document.getElementById('edit-wh-cancel').value   = wh.cancel   || '';
      // Feature toggles
      const autoPrint = !!(data.featureToggles && data.featureToggles.autoPrintEnabled);
      document.getElementById('edit-autoprint-enabled').checked = autoPrint;
      document.getElementById('edit-autoprint-label').textContent = autoPrint ? 'On' : 'Off';
      localStorage.setItem('autoPrint', autoPrint);
      // Populate printer dropdowns — load QZ printer list then set saved values
      const savedKitchen = (data.featureToggles && data.featureToggles.kitchenPrinter) || '';
      const savedBill    = (data.featureToggles && data.featureToggles.billPrinter)    || '';
      loadPrinterDropdowns(savedKitchen, savedBill);
    }
  } catch (_) { /* non-fatal: fields stay empty */ }

  // Phase 3: fetch existing payment config
  try {
    const res = await apiGet(`/admin/restaurant/${r.restaurant_id}/payment-config`);
    if (res.ok) {
      const pc = await res.json();
      document.getElementById('edit-pay-enabled').checked = !!pc.onlinePaymentsEnabled;
      document.getElementById('edit-rzp-key-id').value   = pc.razorpayKeyId || '';
      document.getElementById('edit-rzp-mode').value     = pc.paymentMode   || 'test';
      // Secrets loaded into fields for review/update (blanking means "keep existing")
      document.getElementById('edit-rzp-key-secret').value     = pc.razorpayKeySecret     || '';
      document.getElementById('edit-rzp-webhook-secret').value = pc.razorpayWebhookSecret || '';
      // Restore automation method radio
      const method = pc.onlineAutomationMethod || 'razorpay_qr';
      const methodRadio = document.querySelector(`input[name="edit-automation-method"][value="${method}"]`);
      if (methodRadio) methodRadio.checked = true;
      // Restore WhatsApp webhook URL
      const editWaWebhook = document.getElementById('edit-wa-webhook');
      if (editWaWebhook) editWaWebhook.value = pc.whatsappPaymentWebhook || '';
      if (pc.onlinePaymentsEnabled && (pc.razorpayKeyId || pc.whatsappPaymentWebhook)) {
        document.getElementById('edit-pay-configured-badge').style.display = '';
      }
      togglePaymentFields('edit');
    }
  } catch (_) { /* non-fatal */ }
}

async function saveEdit() {
  const rid    = document.getElementById('edit-rid').value;
  const name   = document.getElementById('edit-name').value.trim();
  const plan   = document.getElementById('edit-plan').value;
  const status = document.getElementById('edit-status').value;
  // Phase 6A.1: subscription fields
  const subStatus    = document.getElementById('edit-sub-status').value;
  const expiryDate   = document.getElementById('edit-expiry-date').value || null;
  const maxUsers     = parseInt(document.getElementById('edit-max-users').value, 10) || 0;

  const webhooks = {
    confirm:  document.getElementById('edit-wh-confirm').value.trim(),
    prepare:  document.getElementById('edit-wh-prepare').value.trim(),
    markPaid: document.getElementById('edit-wh-markpaid').value.trim(),
    cancel:   document.getElementById('edit-wh-cancel').value.trim(),
  };

  // Phase 3: Payment config
  const payEnabled       = document.getElementById('edit-pay-enabled').checked;
  const rzpKeyId         = document.getElementById('edit-rzp-key-id').value.trim();
  const automationMethod = document.querySelector('input[name="edit-automation-method"]:checked')?.value || 'razorpay_qr';
  const waWebhookUrl     = document.getElementById('edit-wa-webhook')?.value.trim() || '';

  if (payEnabled && automationMethod === 'razorpay_qr' && !rzpKeyId) {
    toast('Razorpay Key ID is required for Razorpay QR mode.', 'error');
    return;
  }
  if (payEnabled && automationMethod === 'whatsapp_link' && !waWebhookUrl) {
    toast('Payment Link Webhook URL is required for WhatsApp Link mode.', 'error');
    return;
  }

  try {
    const autoPrintEnabled = document.getElementById('edit-autoprint-enabled').checked;
    const kitchenPrinter   = document.getElementById('edit-kitchen-printer').value;
    const billPrinter      = document.getElementById('edit-bill-printer').value;

    console.log(`[PrintConfig] Print toggle request sent for ${rid} — autoPrintEnabled:${autoPrintEnabled} kitchenPrinter:"${kitchenPrinter}" billPrinter:"${billPrinter}"`);

    const res = await apiPatch(`/admin/restaurant/${rid}`, {
      restaurant_name: name,
      plan,
      account_status: status,
      subscriptionStatus: subStatus,
      expiryDate,
      maxUsers,
      webhooks,
      autoPrintEnabled,
      kitchenPrinter,
      billPrinter,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message);

    console.log(`[PrintConfig] Print config saved — autoPrintEnabled:${autoPrintEnabled} — POS will sync within 45 seconds.`);

    // Save payment config (separate endpoint so it encrypts secrets properly)
    const payPayload = {
      onlinePaymentsEnabled:  payEnabled,
      onlineAutomationMethod: automationMethod,
      whatsappPaymentWebhook: waWebhookUrl,
      razorpayKeyId:          rzpKeyId,
      paymentMode:            document.getElementById('edit-rzp-mode').value,
    };
    const keySecret     = document.getElementById('edit-rzp-key-secret').value.trim();
    const webhookSecret = document.getElementById('edit-rzp-webhook-secret').value.trim();
    // Only include secrets in payload if user typed something (blank = keep existing)
    if (keySecret)     payPayload.razorpayKeySecret     = keySecret;
    if (webhookSecret) payPayload.razorpayWebhookSecret = webhookSecret;
    // If toggling off, always send to clear
    if (!payEnabled) {
      payPayload.razorpayKeySecret     = '';
      payPayload.razorpayWebhookSecret = '';
    }

    console.log(`[PaymentConfig] Payment config request sent for ${rid} — onlinePaymentsEnabled:${payEnabled} method:${automationMethod}`);

    const payRes = await apiPatch(`/admin/restaurant/${rid}/payment-config`, payPayload);
    if (!payRes.ok) {
      const pd = await payRes.json();
      throw new Error('Payment config: ' + (pd.message || 'save failed'));
    }

    toast('Saved!', 'success');
    closeModal('modal-edit');
    await loadData();
  } catch (e) { toast(e.message, 'error'); }
}

// ══════════════════════════════════════════════════════
// QUICK STATUS (Suspend / Activate)
// ══════════════════════════════════════════════════════
async function quickStatus(rid, status) {
  try {
    const res = await apiPatch(`/admin/restaurant/${rid}/status`, { status });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message);
    toast(`${rid} → ${status}`, status === 'suspended' ? 'error' : 'success');
    await loadData();
  } catch (e) { toast(e.message, 'error'); }
}

// ══════════════════════════════════════════════════════
// RESET PASSWORD MODAL
// ══════════════════════════════════════════════════════
function openReset(rid, rname) {
  document.getElementById('reset-rid').value     = rid;
  document.getElementById('reset-rname').textContent = rname;
  document.getElementById('reset-pw').value      = '';
  openModal('modal-reset');
}

function generateResetPw() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$';
  let pw = '';
  for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  document.getElementById('reset-pw').value = pw;
}

async function doResetPassword() {
  const rid   = document.getElementById('reset-rid').value;
  const rname = document.getElementById('reset-rname').textContent;
  const pw    = document.getElementById('reset-pw').value.trim();
  if (!pw || pw.length < 6) { toast('Password must be at least 6 characters', 'error'); return; }

  try {
    const res = await apiPatch(`/admin/reset-password/${rid}`, { password: pw });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message);
    closeModal('modal-reset');
    // Show success modal with new password
    document.getElementById('success-rname').textContent = rname;
    document.getElementById('success-rid').textContent = rid;
    document.getElementById('success-pw').textContent = pw;
    document.getElementById('copy-creds-btn').textContent = '📋 Copy Credentials';
    openModal('modal-reset-success');
    toast('Password reset for ' + rid, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function copyResetCreds() {
  const rid = document.getElementById('success-rid').textContent;
  const pw  = document.getElementById('success-pw').textContent;
  const text = `Restaurant ID: ${rid}\nNew Password: ${pw}`;
  navigator.clipboard.writeText(text).then(() => {
    const btn = document.getElementById('copy-creds-btn');
    btn.textContent = '✅ Copied!';
    btn.style.borderColor = 'rgba(30,127,78,0.4)';
    btn.style.color = 'var(--green)';
    setTimeout(() => { btn.textContent = '📋 Copy Credentials'; btn.style.borderColor=''; btn.style.color=''; }, 2200);
  });
}

// Confirm before suspend
function confirmSuspend(rid, rname) {
  if (confirm(`Suspend "${rname}"?\n\nThis will disable their access to the POS system immediately.`)) {
    quickStatus(rid, 'suspended');
  }
}

// ══════════════════════════════════════════════════════
// VIEW SETTINGS MODAL
// ══════════════════════════════════════════════════════
async function viewSettings(rid, rname) {
  document.getElementById('view-rname').textContent = rname;
  document.getElementById('settings-modal-body').innerHTML = '<div class="table-loading"><div class="spinner"></div><br>Loading…</div>';
  openModal('modal-settings');

  try {
    const res = await apiGet(`/admin/restaurant/${rid}/settings`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message);

    const s = data.settings || {};
    const fields = [
      ['whatsapp',       'WhatsApp Number'],
      ['address',        'Address'],
      ['n8nUrl',         'n8n URL'],
      ['ordersApi',      'Orders API'],
      ['menuApi',        'Menu API'],
      ['orderWebhook',   'Order Webhook'],
      ['confirmWebhook', 'Confirm Webhook (legacy)'],
      ['prepareWebhook', 'Prepare Webhook (legacy)'],
      ['sheetId',        'Google Sheet ID'],
      ['apiKey',         'API Key'],
    ];

    const rows = fields.map(([key, label]) => {
      const val = s[key];
      return `<div class="settings-row">
        <span class="settings-key">${label}</span>
        <span class="settings-val">${val ? escHtml(val) : '<span style="color:var(--ink3);opacity:0.4;">not set</span>'}</span>
        ${val ? '<span class="settings-check" style="color:var(--green);">✓</span>' : ''}
      </div>`;
    }).join('');

    // Phase 2: central webhook rows (superadmin-managed)
    const wh = s.webhooks || {};
    const whFields = [
      [wh.confirm,  '🔔 Confirm Webhook (central)'],
      [wh.prepare,  '🍳 Prepare Webhook (central)'],
      [wh.markPaid, '💳 Mark Paid Webhook (central)'],
    ];
    const whRows = whFields.map(([val, label]) => `<div class="settings-row" style="border-left:3px solid var(--amber);">
        <span class="settings-key">${label}</span>
        <span class="settings-val">${val ? escHtml(val) : '<span style="color:var(--ink3);opacity:0.4;">not set</span>'}</span>
        ${val ? '<span class="settings-check" style="color:var(--green);">✓</span>' : ''}
      </div>`).join('');

    document.getElementById('settings-modal-body').innerHTML = `
      <div style="font-size:11px;font-weight:700;color:var(--ink3);letter-spacing:0.7px;text-transform:uppercase;margin-bottom:8px;">Central Webhooks (Superadmin)</div>
      <div class="settings-grid" style="margin-bottom:16px;">${whRows}</div>

      <div style="font-size:11px;font-weight:700;color:var(--ink3);letter-spacing:0.7px;text-transform:uppercase;margin-bottom:8px;">Feature Toggles</div>
      <div class="settings-grid" style="margin-bottom:16px;">
        <div class="settings-row" style="border-left:3px solid ${data.featureToggles?.autoPrintEnabled ? 'var(--green)' : 'var(--bg3)'};">
          <span class="settings-key">🖨️ Enable Auto Printing</span>
          <span class="settings-val">${data.featureToggles?.autoPrintEnabled
            ? '<span style="color:var(--green);font-weight:700;">✓ Enabled</span>'
            : '<span style="color:var(--ink3);opacity:0.5;">Disabled</span>'}</span>
        </div>
        <div class="settings-row" style="border-left:3px solid ${data.featureToggles?.kitchenPrinter ? 'var(--amber)' : 'var(--bg3)'};">
          <span class="settings-key">🍳 Kitchen Printer</span>
          <span class="settings-val">${data.featureToggles?.kitchenPrinter
            ? escHtml(data.featureToggles.kitchenPrinter)
            : '<span style="color:var(--ink3);opacity:0.5;">auto (first available)</span>'}</span>
        </div>
        <div class="settings-row" style="border-left:3px solid ${data.featureToggles?.billPrinter ? 'var(--amber)' : 'var(--bg3)'};">
          <span class="settings-key">🧾 Bill Printer</span>
          <span class="settings-val">${data.featureToggles?.billPrinter
            ? escHtml(data.featureToggles.billPrinter)
            : '<span style="color:var(--ink3);opacity:0.5;">auto (first available)</span>'}</span>
        </div>
      </div>

      <div style="font-size:11px;font-weight:700;color:var(--ink3);letter-spacing:0.7px;text-transform:uppercase;margin-bottom:8px;">Online Payments (Razorpay)</div>
      <div class="settings-grid" style="margin-bottom:16px;">
        <div class="settings-row" style="border-left:3px solid ${data.paymentConfig?.onlinePaymentsEnabled ? 'var(--green)' : 'var(--bg3)'};">
          <span class="settings-key">Online Payments</span>
          <span class="settings-val">${data.paymentConfig?.onlinePaymentsEnabled
            ? '<span style="color:var(--green);font-weight:700;">✓ Enabled</span>'
            : '<span style="color:var(--ink3);opacity:0.5;">Disabled</span>'}</span>
        </div>
        ${data.paymentConfig?.onlinePaymentsEnabled ? `
        <div class="settings-row">
          <span class="settings-key">Razorpay Key ID</span>
          <span class="settings-val" style="font-family:var(--font-mono);font-size:12px;">${data.paymentConfig.razorpayKeyId ? escHtml(data.paymentConfig.razorpayKeyId) : '<span style="opacity:0.4;">not set</span>'}</span>
          ${data.paymentConfig.razorpayKeyId ? '<span class="settings-check" style="color:var(--green);">✓</span>' : ''}
        </div>
        <div class="settings-row">
          <span class="settings-key">Mode</span>
          <span class="settings-val">
            <span class="payment-mode-badge ${data.paymentConfig.paymentMode || 'test'}">${(data.paymentConfig.paymentMode || 'test').toUpperCase()}</span>
          </span>
        </div>
        <div class="settings-row">
          <span class="settings-key">Key Secret</span>
          <span class="settings-val" style="color:var(--ink3);font-size:12px;">••••••••••••• (encrypted)</span>
          <span class="settings-check" style="color:var(--green);">✓</span>
        </div>` : ''}
      </div>

      <div style="font-size:11px;font-weight:700;color:var(--ink3);letter-spacing:0.7px;text-transform:uppercase;margin-bottom:8px;">Restaurant Settings</div>
      <div class="settings-grid">${rows}</div>
      <div style="margin-top:16px;padding:12px 16px;background:var(--surface2);border-radius:var(--radius-sm);font-size:12px;color:var(--ink3);">
        Restaurant ID: <span class="mono">${escHtml(rid)}</span> &nbsp;·&nbsp;
        Plan: <strong>${escHtml(data.user?.plan || '—')}</strong> &nbsp;·&nbsp;
        Status: <strong>${escHtml(data.user?.account_status || '—')}</strong>
      </div>`;
  } catch (e) {
    document.getElementById('settings-modal-body').innerHTML = `<div class="empty"><div class="empty-icon">⚠️</div><div class="empty-text">${e.message}</div></div>`;
  }
}

// ══════════════════════════════════════════════════════
// MODAL HELPERS
// ══════════════════════════════════════════════════════
function openModal(id)  { document.getElementById(id).classList.add('open'); }
function closeModal(id) { document.getElementById(id).classList.remove('open'); }

document.querySelectorAll('.modal-overlay').forEach(el => {
  el.addEventListener('click', e => { if (e.target === el) el.classList.remove('open'); });
});

// ══════════════════════════════════════════════════════
// API HELPERS
// ══════════════════════════════════════════════════════
// authHeaders() delegates to saAuthHeaders() from shared/auth.js.
// All call-sites in this file (apiGet/apiPost/apiPatch) are unchanged.
// Delegate to shared/api.js when available; fall back to direct fetch if not loaded.
function authHeaders() {
  return (typeof tfSaHeaders === 'function') ? tfSaHeaders() : saAuthHeaders();
}
const apiGet   = (typeof saGet   === 'function') ? saGet   : (path => fetch(API + path, { headers: authHeaders() }));
const apiPost  = (typeof saPost  === 'function') ? saPost  : ((path, body) => fetch(API + path, { method: 'POST',  headers: authHeaders(), body: JSON.stringify(body) }));
const apiPatch = (typeof saPatch === 'function') ? saPatch : ((path, body) => fetch(API + path, { method: 'PATCH', headers: authHeaders(), body: JSON.stringify(body) }));
const apiDelete= (typeof saDelete=== 'function') ? saDelete: (path => fetch(API + path, { method: 'DELETE', headers: authHeaders() }));

// ══════════════════════════════════════════════════════
// TOAST
// ══════════════════════════════════════════════════════
function toast(msg, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const icons = { success: '✓', error: '✕', info: 'ℹ' };
  el.innerHTML = `<span>${icons[type] || '•'}</span><span>${escHtml(String(msg))}</span>`;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ══════════════════════════════════════════════════════
// UTILS
// ══════════════════════════════════════════════════════
function escHtml(str) {
  return String(str)
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

// ══════════════════════════════════════════════════════
// ANALYTICS — CLIENT OVERVIEW TABLE
// ══════════════════════════════════════════════════════
let analyticsCharts = {};   // track Chart instances for destroy/recreate

async function loadAnalytics() {
  const wrap = document.getElementById('analytics-table-wrap');
  if (!wrap) return;
  wrap.innerHTML = '<div class="table-loading"><div class="spinner"></div><br>Loading…</div>';
  try {
    const res = await apiGet('/admin/analytics/overview');
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to load');
    renderAnalyticsTable(data.clients || []);
  } catch (e) {
    wrap.innerHTML = `<div class="empty"><div class="empty-icon">⚠️</div><div class="empty-text">${escHtml(e.message)}</div></div>`;
  }
}

function renderAnalyticsTable(clients) {
  const wrap = document.getElementById('analytics-table-wrap');
  if (!clients.length) {
    wrap.innerHTML = '<div class="empty"><div class="empty-icon">📊</div><div class="empty-text">No order data yet</div></div>';
    return;
  }
  const fmt = n => '₹' + (n || 0).toLocaleString('en-IN');
  const ago = ts => {
    if (!ts) return '—';
    const d = Math.floor((Date.now() - new Date(ts)) / 60000);
    if (d < 60) return d + 'm ago';
    if (d < 1440) return Math.floor(d/60) + 'h ago';
    return Math.floor(d/1440) + 'd ago';
  };

  // Store clients array so onclick can reference by index
  window._analyticsClients = clients;
  const maxRev = Math.max(...clients.map(c => c.total_revenue || 0)) || 1;

  wrap.innerHTML = `<table class="leaderboard-table">
    <thead><tr>
      <th style="width:48px;">#</th>
      <th>Restaurant</th><th>Plan</th><th>Status</th><th>Expiry</th>
      <th>Total Orders</th><th>Revenue</th>
      <th>Active Today</th><th>Last Order</th><th></th>
    </tr></thead>
    <tbody>${clients.map((c, idx) => {
      const rid   = c.restaurant_id   || '';
      const rname = c.restaurant_name || '—';
      const plan  = c.plan            || '—';
      const rankCls = idx === 0 ? 'gold' : idx === 1 ? 'silver' : idx === 2 ? 'bronze' : 'other';
      const rankLabel = idx < 3 ? ['🥇','🥈','🥉'][idx] : `${idx+1}`;
      const revPct = Math.round(((c.total_revenue||0)/maxRev)*100);
      return `
      <tr>
        <td><div class="lb-rank ${rankCls}">${rankLabel}</div></td>
        <td>
          <div style="font-weight:600;color:var(--ink);">${escHtml(rname)}</div>
          <div style="font-size:11px;font-family:var(--font-mono);color:var(--ink3);margin-top:2px;">${escHtml(rid || '—')}</div>
        </td>
        <td><span class="badge badge-plan">${escHtml(plan)}</span></td>
        <td>${statusBadge(c.account_status || '')}</td>
        <td style="font-size:11px;color:${c.expiryDate && new Date(c.expiryDate) < new Date() ? '#dc2626' : 'var(--ink3)'};">${c.expiryDate ? new Date(c.expiryDate).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}) : '—'}</td>
        <td style="font-family:var(--font-mono);font-weight:600;">${(c.total_orders || 0).toLocaleString()}</td>
        <td>
          <div style="font-family:var(--font-mono);font-weight:600;color:var(--green);">${fmt(c.total_revenue)}</div>
          <div class="lb-revenue-bar" style="width:${revPct}%;max-width:80px;"></div>
        </td>
        <td>${c.active_today
          ? '<span class="active-dot"></span><span style="font-size:12px;color:var(--green);font-weight:600;">Active</span>'
          : '<span class="inactive-dot"></span><span style="font-size:12px;color:var(--ink3);">Quiet</span>'}</td>
        <td style="font-size:12px;color:var(--ink3);">${ago(c.last_order_at)}</td>
        <td><button class="btn btn-ghost btn-sm" onclick="openClientDetail_idx(${idx})" style="white-space:nowrap;">View →</button></td>
      </tr>`;
    }).join('')}
    </tbody>
  </table>`;
}

// Safe index-based bridge — avoids inline JS string injection from restaurant names containing quotes
function openClientDetail_idx(idx) {
  const c = (window._analyticsClients || [])[idx];
  if (!c) return;
  openClientDetail(c.restaurant_id || '', c.restaurant_name || '');
}

// ══════════════════════════════════════════════════════
// ANALYTICS — CLIENT DETAIL VIEW
// ══════════════════════════════════════════════════════
function analyticsShowOverview() {
  document.getElementById('analytics-overview-panel').style.display = '';
  document.getElementById('analytics-detail-panel').style.display   = 'none';
  // Destroy chart instances so canvas is clean on next open
  Object.values(analyticsCharts).forEach(c => { try { c.destroy(); } catch(_){} });
  analyticsCharts = {};
}

async function openClientDetail(rid, rname) {
  document.getElementById('analytics-overview-panel').style.display = 'none';
  const panel = document.getElementById('analytics-detail-panel');
  panel.style.display = '';
  document.getElementById('detail-rname').textContent = rname || rid;
  document.getElementById('detail-rid').textContent   = rid;
  document.getElementById('detail-plan').textContent  = '…';
  document.getElementById('detail-status').textContent = '…';
  document.getElementById('detail-kpi-cards').innerHTML = '<div style="color:var(--ink3);font-size:13px;padding:8px 0;grid-column:1/-1;">Loading…</div>';
  document.getElementById('detail-funnel').innerHTML   = '';
  document.getElementById('detail-top-items').innerHTML    = '';
  document.getElementById('detail-recent-orders').innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--ink3);padding:20px;">Loading…</td></tr>';

  // Destroy any previous chart instances
  Object.values(analyticsCharts).forEach(c => { try { c.destroy(); } catch(_){} });
  analyticsCharts = {};

  try {
    const res  = await apiGet(`/admin/analytics/${rid}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to load');
    renderClientDetail(data);
  } catch (e) {
    document.getElementById('detail-kpi-cards').innerHTML =
      `<div class="empty" style="grid-column:1/-1;"><div class="empty-icon">⚠️</div><div class="empty-text">${escHtml(e.message)}</div></div>`;
  }
}

function renderClientDetail(data) {
  // ── Defensive top-level guards ─────────────────────────────────────────────
  const r   = data.restaurant    || {};
  const rev = data.revenue       || {};
  const sc  = data.status_counts || {};

  document.getElementById('detail-plan').textContent   = r.plan           || '—';
  document.getElementById('detail-status').textContent = r.account_status || '—';
  // Phase 6A.1: subscription info
  if (document.getElementById('detail-sub-status')) {
    document.getElementById('detail-sub-status').textContent = r.subscriptionStatus || r.account_status || '—';
  }
  if (document.getElementById('detail-expiry')) {
    document.getElementById('detail-expiry').textContent = r.expiryDate
      ? new Date(r.expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
      : '—';
  }

  const fmt = n => '₹' + (n || 0).toLocaleString('en-IN');

  // ── Compute derived KPIs ──────────────────────────────────────────────────
  const totalOrders  = rev.total_orders  || 0;
  const totalRevenue = rev.total         || 0;
  const paidOrders   = sc.Paid           || 0;
  const cancelled    = sc.Cancelled      || 0;
  const aov          = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
  const paidPct      = totalOrders > 0 ? ((paidOrders / totalOrders) * 100).toFixed(1) : '0.0';
  const cancelPct    = totalOrders > 0 ? ((cancelled / totalOrders) * 100).toFixed(1) : '0.0';
  const activeNow    = (sc.Pending || 0) + (sc.Preparing || 0);

  // ── KPI Row ────────────────────────────────────────────────────────────────
  document.getElementById('detail-kpi-cards').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-header">
        <div class="kpi-icon">📦</div>
        <span class="kpi-trend neutral">ALL TIME</span>
      </div>
      <div class="kpi-value">${totalOrders.toLocaleString()}</div>
      <div class="kpi-label">Total Orders</div>
      <div class="kpi-micro">${(rev.month_orders||0).toLocaleString()} this month</div>
    </div>
    <div class="kpi-card kpi-green">
      <div class="kpi-header">
        <div class="kpi-icon">💰</div>
        <span class="kpi-trend up">REVENUE</span>
      </div>
      <div class="kpi-value" style="font-size:22px;">${fmt(totalRevenue)}</div>
      <div class="kpi-label">Total Revenue</div>
      <div class="kpi-micro">${fmt(rev.month_total)} this month</div>
    </div>
    <div class="kpi-card kpi-blue">
      <div class="kpi-header">
        <div class="kpi-icon">📊</div>
        <span class="kpi-trend neutral">AOV</span>
      </div>
      <div class="kpi-value" style="font-size:24px;">${fmt(aov)}</div>
      <div class="kpi-label">Avg Order Value</div>
      <div class="kpi-micro">Per completed order</div>
    </div>
    <div class="kpi-card kpi-teal">
      <div class="kpi-header">
        <div class="kpi-icon">✅</div>
        <span class="kpi-trend ${parseFloat(paidPct) >= 60 ? 'up' : 'down'}">${paidPct}%</span>
      </div>
      <div class="kpi-value">${paidOrders.toLocaleString()}</div>
      <div class="kpi-label">Paid Conversion</div>
      <div class="kpi-micro">${paidPct}% of all orders paid</div>
    </div>
    <div class="kpi-card kpi-red">
      <div class="kpi-header">
        <div class="kpi-icon">❌</div>
        <span class="kpi-trend ${parseFloat(cancelPct) > 15 ? 'down' : 'up'}">${cancelPct}%</span>
      </div>
      <div class="kpi-value">${cancelled.toLocaleString()}</div>
      <div class="kpi-label">Cancel Rate</div>
      <div class="kpi-micro">${cancelPct}% cancellation rate</div>
    </div>
    <div class="kpi-card kpi-purple">
      <div class="kpi-header">
        <div class="kpi-icon">⚡</div>
        <span class="kpi-trend ${activeNow > 0 ? 'up' : 'neutral'}">${activeNow > 0 ? 'LIVE' : 'QUIET'}</span>
      </div>
      <div class="kpi-value">${activeNow}</div>
      <div class="kpi-label">Active Now</div>
      <div class="kpi-micro">${sc.Pending||0} pending · ${sc.Preparing||0} preparing</div>
    </div>`;

  // Also keep legacy detail-cards for backward compat (hidden/empty)
  if (document.getElementById('detail-cards')) {
    document.getElementById('detail-cards').innerHTML = '';
  }

  // ── Daily trend charts ─────────────────────────────────────────────────────
  const trend = data.daily_trend || [];
  const labels    = trend.map(d => (d._id && typeof d._id === 'string') ? d._id.slice(5) : '—');
  const orderVals = trend.map(d => d.orders  || 0);
  const revVals   = trend.map(d => d.revenue || 0);

  const gridColor = 'rgba(221,215,206,0.5)';
  const tickColor = '#6b5f4a';

  const baseScales = {
    x: { ticks: { font: { size: 10 }, color: tickColor, maxTicksLimit: 10 }, grid: { display: false }, border: { display: false } },
    y: { ticks: { font: { size: 10 }, color: tickColor }, grid: { color: gridColor }, border: { display: false }, beginAtZero: true },
  };

  try {
    analyticsCharts.orders = new Chart(document.getElementById('chart-orders'), {
      type: 'line',
      data: {
        labels,
        datasets: [{
          data: orderVals,
          borderColor: '#c47c1a',
          backgroundColor: 'rgba(196,124,26,0.08)',
          tension: 0.4, fill: true,
          pointRadius: 2, pointHoverRadius: 5,
          pointBackgroundColor: '#c47c1a',
          borderWidth: 2,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => ' ' + ctx.parsed.y + ' orders' } } },
        scales: baseScales,
      },
    });
  } catch(e) { console.error('[Analytics] Orders chart error:', e); }

  try {
    analyticsCharts.revenue = new Chart(document.getElementById('chart-revenue'), {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          data: revVals,
          backgroundColor: 'rgba(30,127,78,0.65)',
          hoverBackgroundColor: 'rgba(30,127,78,0.9)',
          borderRadius: 6, borderSkipped: false,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => ' ₹' + (ctx.parsed.y||0).toLocaleString('en-IN') } } },
        scales: baseScales,
      },
    });
  } catch(e) { console.error('[Analytics] Revenue chart error:', e); }

  // ── Order Funnel ────────────────────────────────────────────────────────────
  const funnelSteps = [
    { label: 'Created',   key: null,         color: '#6b5f4a', computed: totalOrders },
    { label: 'Confirmed', key: 'Confirmed',  color: '#1a5fa8' },
    { label: 'Preparing', key: 'Preparing',  color: '#e8930d' },
    { label: 'Paid',      key: 'Paid',       color: '#1e7f4e' },
    { label: 'Cancelled', key: 'Cancelled',  color: '#c0392b' },
  ];
  const funnelTop = totalOrders || 1;
  const funnelHTML = funnelSteps.map(step => {
    const count = step.computed !== undefined ? step.computed : (sc[step.key] || 0);
    const pct   = ((count / funnelTop) * 100).toFixed(0);
    return `<div class="funnel-step">
      <div class="funnel-dot" style="background:${step.color};"></div>
      <span class="funnel-label">${step.label}</span>
      <div class="funnel-bar-track"><div class="funnel-bar-fill" style="width:${pct}%;background:${step.color};opacity:0.8;"></div></div>
      <span class="funnel-count">${count.toLocaleString()}</span>
      <span class="funnel-pct">${pct}%</span>
    </div>`;
  }).join('');
  document.getElementById('detail-funnel').innerHTML = funnelHTML;

  // ── Status doughnut ────────────────────────────────────────────────────────
  const statusLabels = ['Pending','Preparing','Confirmed','Ready','Paid','Cancelled'];
  const statusColors = ['#e8930d','#1a5fa8','#7c3aed','#c47c1a','#1e7f4e','#c0392b'];
  const statusData   = statusLabels.map(s => sc[s] || 0);

  try {
    analyticsCharts.status = new Chart(document.getElementById('chart-status'), {
      type: 'doughnut',
      data: {
        labels: statusLabels,
        datasets: [{ data: statusData, backgroundColor: statusColors, borderWidth: 3, borderColor: '#fffef9', hoverOffset: 6 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        cutout: '68%',
        plugins: { legend: { display: false } },
      },
    });
    // Build custom legend
    const legendEl = document.getElementById('legend-status');
    if (legendEl) {
      const total = statusData.reduce((a,b) => a+b, 0) || 1;
      legendEl.innerHTML = statusLabels.map((lbl, i) => `
        <div class="donut-legend-item">
          <div class="donut-legend-dot" style="background:${statusColors[i]};"></div>
          <span class="donut-legend-label">${lbl}</span>
          <span class="donut-legend-val">${statusData[i]}</span>
        </div>`).join('');
    }
  } catch(e) { console.error('[Analytics] Status chart error:', e); }

  // ── Payment split doughnut ─────────────────────────────────────────────────
  const pSplit  = data.payment_split || [];
  const pLabels = pSplit.map(p => p._id || 'Unknown');
  const pData   = pSplit.map(p => p.count || 0);
  const pColors = ['#c47c1a','#1a5fa8','#1e7f4e','#7c3aed','#c0392b'];

  try {
    analyticsCharts.payment = new Chart(document.getElementById('chart-payment'), {
      type: 'doughnut',
      data: {
        labels: pLabels.length ? pLabels : ['No data'],
        datasets: [{ data: pData.length ? pData : [1],
          backgroundColor: pLabels.length ? pColors.slice(0, pLabels.length) : ['#ddd7ce'],
          borderWidth: 3, borderColor: '#fffef9', hoverOffset: 6 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        cutout: '68%',
        plugins: { legend: { display: false } },
      },
    });
    // Build custom legend
    const payLegend = document.getElementById('legend-payment');
    if (payLegend && pLabels.length) {
      payLegend.innerHTML = pLabels.map((lbl, i) => `
        <div class="donut-legend-item">
          <div class="donut-legend-dot" style="background:${pColors[i]||'#ccc'};"></div>
          <span class="donut-legend-label">${escHtml(lbl)}</span>
          <span class="donut-legend-val">${pData[i]||0}</span>
        </div>`).join('');
    }
  } catch(e) { console.error('[Analytics] Payment chart error:', e); }

  // ── Top items ──────────────────────────────────────────────────────────────
  const topItems = data.top_items || [];
  const maxCount = topItems[0]?.count || 1;
  document.getElementById('detail-top-items').innerHTML = topItems.length
    ? topItems.map((item, idx) => {
        const itemName  = item.name  || 'Unknown';
        const itemCount = item.count || 0;
        return `
        <div class="top-item-row">
          <span class="top-item-rank">#${idx+1}</span>
          <span class="top-item-name">${escHtml(itemName)}</span>
          <div class="top-item-bar-wrap"><div class="top-item-bar" style="width:${Math.round(itemCount/maxCount*100)}%"></div></div>
          <span class="top-item-count">${itemCount}</span>
        </div>`;
      }).join('')
    : '<div style="color:var(--ink3);font-size:13px;padding:8px;">No item data yet</div>';

  // ── Recent orders table ────────────────────────────────────────────────────
  const orders = data.recent_orders || [];
  const statusPillColors = {
    Pending:   {bg:'var(--amber-light)',  color:'var(--gold)'},
    Preparing: {bg:'var(--blue-light)',   color:'var(--blue)'},
    Confirmed: {bg:'var(--green-light)',  color:'var(--green)'},
    Ready:     {bg:'var(--green-light)',  color:'var(--green)'},
    Paid:      {bg:'var(--green-light)',  color:'var(--green)'},
    Cancelled: {bg:'var(--red-light)',    color:'var(--red)'},
  };
  document.getElementById('detail-recent-orders').innerHTML = orders.length
    ? orders.map(o => {
        const ts = o.created_at ? new Date(o.created_at).toLocaleString('en-IN',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : '—';
        const pill = statusPillColors[o.status] || {bg:'var(--bg2)',color:'var(--ink3)'};
        return `<tr>
          <td style="font-family:var(--font-mono);font-size:11px;">${escHtml(o.id || '—')}</td>
          <td>${escHtml(o.customer || '—')}</td>
          <td style="max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(o.items||'')}">${escHtml((o.items||'').slice(0,36))}${(o.items||'').length>36?'…':''}</td>
          <td style="font-family:var(--font-mono);">₹${(o.amount||0).toLocaleString('en-IN')}</td>
          <td><span class="status-pill" style="background:${pill.bg};color:${pill.color};">${escHtml(o.status||'—')}</span></td>
          <td style="font-size:11px;color:var(--ink3);">${ts}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="6" style="text-align:center;color:var(--ink3);padding:20px;">No orders yet</td></tr>';
}

// ══════════════════════════════════════════════════════
// POS USERS — CREATE (NEW)
// ══════════════════════════════════════════════════════
async function createPosUser() {
  const userId       = document.getElementById('u-userid').value.trim();
  const password     = document.getElementById('u-password').value.trim();
  const role         = document.getElementById('u-role').value;
  const email        = document.getElementById('u-email').value.trim();
  const restaurantId = document.getElementById('u-restaurant-id').value.trim();
  const btn          = document.getElementById('create-user-btn');
  const result       = document.getElementById('create-user-result');

  if (!userId || !password) { toast('User ID and password are required.', 'error'); return; }
  if (password.length < 6)  { toast('Password must be at least 6 characters.', 'error'); return; }
  // 7F.1C.2 — For non-superadmin POS roles, restaurant_id is required for proper scoping
  const nonGlobalRoles = ['admin','manager','cashier','kitchen','waiter','staff'];
  if (nonGlobalRoles.includes(role) && !restaurantId) {
    toast('Restaurant ID is required for role "' + role + '" to enable restaurant-aware authentication.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Creating…';
  result.style.display = 'none';

  try {
    const res  = await apiPost('/admin/create-user', { userId, password, role, email: email || null, restaurant_id: restaurantId || null });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to create user');

    // 7F.1C.2 — Show restaurant context binding confirmation
    const restaurantName = restaurantId
      ? (allRestaurants.find(r => r.restaurant_id === restaurantId) || {}).restaurant_name || ''
      : '';

    result.style.display = 'block';
    result.innerHTML = `
      <div style="background:var(--green-light);border:1px solid rgba(30,127,78,0.3);border-radius:var(--radius-sm);padding:16px;">
        <div style="font-weight:700;color:var(--green);margin-bottom:8px;">User Created!</div>
        <div style="font-size:13px;color:var(--ink3);display:grid;gap:6px;">
          <div><strong>User ID:</strong> <span class="mono">${escHtml(data.userId)}</span></div>
          <div><strong>Role:</strong> <span class="badge badge-plan">${escHtml(data.role)}</span></div>
          ${data.email ? `<div><strong>Email:</strong> ${escHtml(data.email)}</div>` : ''}
          ${data.restaurant_id
            ? `<div><strong>Restaurant Scope:</strong> <span class="mono">${escHtml(data.restaurant_id)}</span>${restaurantName ? ' — ' + escHtml(restaurantName) : ''}</div>`
            : '<div style="color:#f59e0b;">⚠️ Not linked to a restaurant — user will have no restaurant scope.</div>'}
          <div style="margin-top:4px;padding:10px;background:rgba(30,127,78,0.08);border-radius:6px;font-family:var(--font-mono);font-size:12px;">
            Login → User ID: ${escHtml(data.userId)}<br>Password: ${escHtml(password)}
          </div>
        </div>
      </div>`;
    toast('User created: ' + data.userId, 'success');
    clearUserForm(true);
  } catch (e) {
    toast(e.message, 'error');
  }

  btn.disabled = false;
  btn.innerHTML = 'Create User';
}

function clearUserForm(keepResult) {
  ['u-userid','u-password','u-email','u-restaurant-id'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  document.getElementById('u-role').value = 'staff';
  if (!keepResult) document.getElementById('create-user-result').style.display = 'none';
}

// ══════════════════════════════════════════════════════════════
// MANAGE USERS — per-restaurant POS user management
// ══════════════════════════════════════════════════════════════

// State for the currently open restaurant in the modal
let _muRid   = '';
let _muRname = '';

// Open the modal and load users for a given restaurant
async function openManageUsers(rid, rname) {
  _muRid   = rid;
  _muRname = rname;

  // Reset UI state
  document.getElementById('mu-restaurant-label').textContent = rid;
  document.getElementById('mu-count-total').textContent = '—';
  document.getElementById('mu-count-admin').textContent = '—';
  document.getElementById('mu-count-staff').textContent = '—';
  document.getElementById('mu-users-wrap').innerHTML =
    '<div class="table-loading"><div class="spinner"></div><br>Loading users…</div>';
  document.getElementById('mu-add-form').style.display = 'none';
  document.getElementById('mu-add-result').style.display = 'none';
  clearMuAddForm();

  openModal('modal-manage-users');
  await loadMuUsers();
}

// Fetch users from API and render
async function loadMuUsers() {
  try {
    const res  = await apiGet(`/admin/restaurant/${_muRid}/users`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to load users');

    const users = data.users || [];
    const admins = users.filter(u => u.role === 'admin').length;
    const staff  = users.filter(u => u.role === 'staff').length;

    document.getElementById('mu-count-total').textContent = users.length;
    document.getElementById('mu-count-admin').textContent = admins;
    document.getElementById('mu-count-staff').textContent = staff;
    document.getElementById('mu-restaurant-label').textContent =
      `${data.restaurant_name || _muRname}  ·  ${_muRid}`;

    renderMuUsers(users);
  } catch (e) {
    document.getElementById('mu-users-wrap').innerHTML =
      `<div class="empty"><div class="empty-icon">⚠️</div><div class="empty-text">${escHtml(e.message)}</div></div>`;
  }
}

// Render the users table
function renderMuUsers(users) {
  const wrap = document.getElementById('mu-users-wrap');

  if (!users.length) {
    wrap.innerHTML = `
      <div class="empty" style="padding:40px 24px;">
        <div class="empty-icon">👤</div>
        <div class="empty-text">No POS users linked to this restaurant yet.</div>
        <div style="margin-top:8px;font-size:12px;color:var(--ink3);">Use the "Add User" button above to create one.</div>
      </div>`;
    return;
  }

  const rows = users.map(u => {
    const joinDate = u.created_at
      ? new Date(u.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      : '—';
    const roleBadge = u.role === 'admin'
      ? `<span class="role-badge role-badge-admin">
           <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
           admin
         </span>`
      : `<span class="role-badge role-badge-staff">
           <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
           staff
         </span>`;

    return `<tr>
      <td>
        <div style="display:flex;align-items:center;gap:8px;">
          <div style="width:30px;height:30px;border-radius:50%;background:${u.role === 'admin' ? 'linear-gradient(135deg,#ff6d00,#e65100)' : 'linear-gradient(135deg,var(--blue),#1a5fa8)'};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
            <span style="font-size:11px;font-weight:800;color:#fff;font-family:var(--font-head);">${escHtml(u.userId.charAt(0).toUpperCase())}</span>
          </div>
          <div>
            <div style="font-family:var(--font-mono);font-size:12px;font-weight:500;color:var(--ink);">${escHtml(u.userId)}</div>
            ${u.email ? `<div style="font-size:11px;color:var(--ink3);margin-top:1px;">${escHtml(u.email)}</div>` : ''}
          </div>
        </div>
      </td>
      <td>${roleBadge}</td>
      <td style="font-size:11px;color:var(--ink3);">${joinDate}</td>
      <td>
        <div class="actions-bar" style="gap:5px;">
          <button class="btn btn-action-reset btn-sm" onclick="openUserReset('${escHtml(u.userId)}')" title="Reset password for this user">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            Reset PW
          </button>
          <button class="btn btn-sm" style="background:var(--red-light);color:var(--red);border:1px solid rgba(192,57,43,0.22);font-size:12px;" onclick="confirmDeleteUser('${escHtml(u.userId)}')" title="Delete this user">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
            Delete
          </button>
        </div>
      </td>
    </tr>`;
  }).join('');

  wrap.innerHTML = `
    <div style="border:1px solid var(--bg3);border-radius:var(--radius-sm);overflow:hidden;margin-bottom:4px;">
      <table class="user-table">
        <thead><tr>
          <th>User ID</th>
          <th>Role</th>
          <th>Created</th>
          <th>Actions</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// Toggle the Add User inline form
function toggleAddUserForm() {
  const form = document.getElementById('mu-add-form');
  const isOpen = form.style.display !== 'none';
  form.style.display = isOpen ? 'none' : 'block';
  if (!isOpen) document.getElementById('mu-new-userid').focus();
}

function clearMuAddForm() {
  ['mu-new-userid','mu-new-password','mu-new-email'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const roleEl = document.getElementById('mu-new-role');
  if (roleEl) roleEl.value = 'staff';
  const result = document.getElementById('mu-add-result');
  if (result) result.style.display = 'none';
}

function muGenPw() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$';
  let pw = '';
  for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  document.getElementById('mu-new-password').value = pw;
}

// Create a new user linked to the current restaurant
async function muAddUser() {
  const userId   = document.getElementById('mu-new-userid').value.trim();
  const password = document.getElementById('mu-new-password').value.trim();
  const role     = document.getElementById('mu-new-role').value;
  const email    = document.getElementById('mu-new-email').value.trim();
  const btn      = document.getElementById('mu-add-btn');
  const result   = document.getElementById('mu-add-result');

  if (!userId) { toast('User ID is required', 'error'); return; }
  if (!password || password.length < 6) { toast('Password must be at least 6 characters', 'error'); return; }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-sm"></span> Creating…';
  result.style.display = 'none';

  try {
    const res  = await apiPost('/admin/create-user', {
      userId,
      password,
      role,
      email:         email || null,
      restaurant_id: _muRid,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to create user');

    // Show inline success
    result.style.display = 'block';
    result.innerHTML = `
      <div style="background:var(--green-light);border:1px solid rgba(30,127,78,0.3);border-radius:var(--radius-sm);padding:12px 14px;display:flex;align-items:center;gap:10px;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--green)" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
        <div>
          <div style="font-weight:700;color:var(--green);font-size:13px;">User created!</div>
          <div style="font-size:12px;color:var(--ink3);margin-top:2px;">
            <span style="font-family:var(--font-mono);">${escHtml(data.userId)}</span>
            · <span class="role-badge ${data.role === 'admin' ? 'role-badge-admin' : 'role-badge-staff'}" style="font-size:10px;padding:2px 7px;">${escHtml(data.role)}</span>
          </div>
        </div>
      </div>`;

    toast(`User "${data.userId}" created`, 'success');
    clearMuAddForm();

    // Reload user list
    await loadMuUsers();
  } catch (e) {
    toast(e.message, 'error');
  }

  btn.disabled = false;
  btn.innerHTML = 'Create User';
}

// ── Reset password for a POS user ──────────────────────────────────────────
function openUserReset(userId) {
  document.getElementById('ur-userid').value          = userId;
  document.getElementById('ur-userid-display').textContent = userId;
  document.getElementById('ur-user-label').textContent = userId;
  document.getElementById('ur-pw').value              = '';
  document.getElementById('ur-submit-btn').disabled   = false;
  document.getElementById('ur-submit-btn').innerHTML  =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> Reset Password';
  openModal('modal-user-reset');
}

function urGenPw() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$';
  let pw = '';
  for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  document.getElementById('ur-pw').value = pw;
}

async function doUserResetPassword() {
  const userId = document.getElementById('ur-userid').value;
  const pw     = document.getElementById('ur-pw').value.trim();
  const btn    = document.getElementById('ur-submit-btn');

  if (!pw || pw.length < 6) { toast('Password must be at least 6 characters', 'error'); return; }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-sm"></span> Resetting…';

  try {
    const res  = await apiPatch(`/admin/user/${encodeURIComponent(userId)}/reset-password`, { password: pw });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to reset');

    closeModal('modal-user-reset');

    // Show success modal
    document.getElementById('urs-userid').textContent         = userId;
    document.getElementById('urs-userid-display').textContent = userId;
    document.getElementById('urs-pw').textContent             = pw;
    document.getElementById('urs-copy-btn').textContent       = '📋 Copy Credentials';
    document.getElementById('urs-copy-btn').style.borderColor = '';
    document.getElementById('urs-copy-btn').style.color       = '';
    openModal('modal-user-reset-success');
    toast('Password updated for ' + userId, 'success');
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> Reset Password';
  }
}

function copyUserCreds() {
  const uid = document.getElementById('urs-userid-display').textContent;
  const pw  = document.getElementById('urs-pw').textContent;
  navigator.clipboard.writeText(`User ID: ${uid}\nNew Password: ${pw}`).then(() => {
    const btn = document.getElementById('urs-copy-btn');
    btn.textContent = '✅ Copied!';
    btn.style.borderColor = 'rgba(30,127,78,0.4)';
    btn.style.color = 'var(--green)';
    setTimeout(() => { btn.textContent = '📋 Copy Credentials'; btn.style.borderColor=''; btn.style.color=''; }, 2200);
  });
}

function closeUserResetSuccess() {
  closeModal('modal-user-reset-success');
  // Re-open the manage users modal to continue managing
  openModal('modal-manage-users');
}

// ── Delete a POS user ────────────────────────────────────────────────────────
async function confirmDeleteUser(userId) {
  if (!confirm(`Delete user "${userId}"?\n\nThis action cannot be undone. The user will lose all access immediately.`)) return;

  try {
    const res  = await apiDelete(`/admin/user/${encodeURIComponent(userId)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to delete');

    toast(`User "${userId}" deleted`, 'success');
    await loadMuUsers();  // Refresh the list
  } catch (e) {
    toast(e.message, 'error');
  }
}