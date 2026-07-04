/* ══════════════════════════════════════════════════════
   NextGen Automations — Login System
   Phase 7K.1H → 7F.1A — Runtime Authentication Polish
   ══════════════════════════════════════════════════════ */

'use strict';

// ── Cursor glow ────────────────────────────────────────────────────────────
const cursorGlow = document.getElementById('cursor-glow');
if (cursorGlow) {
  document.addEventListener('mousemove', e => {
    cursorGlow.style.left = e.clientX + 'px';
    cursorGlow.style.top  = e.clientY + 'px';
  }, { passive: true });
}

// ── Password visibility toggle ─────────────────────────────────────────────
const pwToggle = document.getElementById('pwToggle');
const pwInput  = document.getElementById('password');
const eyeIcon  = document.getElementById('eyeIcon');

if (pwToggle && pwInput) {
  pwToggle.addEventListener('click', () => {
    const isPass = pwInput.type === 'password';
    pwInput.type = isPass ? 'text' : 'password';
    pwToggle.setAttribute('aria-label', isPass ? 'Hide password' : 'Show password');

    eyeIcon.innerHTML = isPass
      ? '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>'
      : '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>';
  });
}

// ── Clear errors on input ──────────────────────────────────────────────────
['userId', 'password'].forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => {
    el.classList.remove('error');
    const hint = document.getElementById(id + '-hint');
    if (hint) hint.classList.remove('show');
    hideError();
  });
});

// ── Enter key submits ──────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) {
    const btn = document.getElementById('loginBtn');
    if (btn && !btn.disabled) handleLogin();
  }
});

// ── UI helpers ─────────────────────────────────────────────────────────────
function setButtonLoading(loading, label) {
  const btn      = document.getElementById('loginBtn');
  const btnLabel = document.getElementById('btnLabel');
  const btnIcon  = document.getElementById('btnIcon');
  if (!btn) return;

  btn.disabled = loading;
  const card = document.getElementById('loginCard');
  if (card) card.classList.toggle('is-loading', loading);

  if (loading) {
    if (btnLabel) btnLabel.textContent = label || 'Signing in…';
    if (btnIcon)  btnIcon.outerHTML = '<span class="spinner" id="btnIcon" aria-hidden="true"></span>';
  } else {
    if (btnLabel) btnLabel.textContent = 'Sign In';
    const spinnerEl = document.getElementById('btnIcon');
    if (spinnerEl) spinnerEl.outerHTML = `<svg class="btn-arrow" id="btnIcon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>`;
    if (card) card.classList.remove('is-loading');
  }
}

function showError(msg) {
  const errEl   = document.getElementById('errorMsg');
  const errText = document.getElementById('errorText');
  if (!errEl) return;
  if (errText) errText.textContent = msg;
  errEl.classList.add('show');
  hideSuccess();
}

function hideError() {
  const errEl = document.getElementById('errorMsg');
  if (errEl) errEl.classList.remove('show');
}

function showSuccess(msg) {
  const el   = document.getElementById('successMsg');
  const text = document.getElementById('successText');
  if (!el) return;
  if (text) text.textContent = msg;
  el.classList.add('show');
  hideError();
}

function hideSuccess() {
  const el = document.getElementById('successMsg');
  if (el) el.classList.remove('show');
}

function showFieldError(fieldId, msg) {
  const field = document.getElementById(fieldId);
  const hint  = document.getElementById(fieldId + '-hint');
  if (field) field.classList.add('error');
  if (hint && msg) { hint.textContent = msg; hint.classList.add('show'); }
}

function clearFieldErrors() {
  ['userId', 'password'].forEach(id => {
    const field = document.getElementById(id);
    const hint  = document.getElementById(id + '-hint');
    if (field) field.classList.remove('error', 'success');
    if (hint)  hint.classList.remove('show');
  });
}

// ── Main login handler ─────────────────────────────────────────────────────
// 7F.1A.1/7F.1A.2 — uses saveSession() and redirectByRole() from auth.js.
// No direct localStorage writes here; all session persistence is in auth.js.

async function handleLogin() {
  const userId   = (document.getElementById('userId')?.value || '').trim();
  const password = document.getElementById('password')?.value || '';

  clearFieldErrors();
  hideError();
  hideSuccess();

  // ── Validation ───────────────────────────────────────────────────────────
  let hasError = false;
  if (!userId) {
    showFieldError('userId', 'Please enter your User ID or phone number.');
    hasError = true;
  }
  if (!password) {
    showFieldError('password', 'Please enter your password or PIN.');
    hasError = true;
  }
  if (hasError) {
    if (!userId) document.getElementById('userId')?.focus();
    else          document.getElementById('password')?.focus();
    return;
  }

  setButtonLoading(true, 'Signing in…');

  try {

    // ── Demo mode ─────────────────────────────────────────────────────────
    if (userId === 'demo' && password === 'demo123') {
      const fakeToken = 'demo_jwt_token_' + Date.now();
      const fakeUser  = { userId:'demo', restaurant_id:'demo_rest_001', restaurant_name:'Demo Restaurant', role:'admin' };
      // 7F.1A.1 — use saveSession() from auth.js instead of raw localStorage writes
      saveSession(fakeToken, fakeUser, 'admin');
      showSuccess('Demo session started — redirecting…');
      setTimeout(() => { window.location.href = '../services/services.html'; }, 600);
      return;
    }

    // ── Real API call ──────────────────────────────────────────────────────
    // 7F.1H — [SECURITY] Do not log userId in production; use a hash or redact
    console.log('[login] Sending login request…');

    const res = await tfPost(tfApiBase() + '/api/login', { userId, password });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const code = data.code || '';
      let msg    = data.message || 'Invalid credentials. Please try again.';

      if (code === 'SUBSCRIPTION_EXPIRED') {
        msg = 'Subscription expired. Please contact your administrator to renew.';
      } else if (code === 'SUSPENDED') {
        msg = 'Account suspended. Please contact support.';
      } else if (code === 'ACCOUNT_LOCKED') {
        msg = 'Account locked after multiple failed attempts. Try again later.';
      } else if (code === 'INVALID_CREDENTIALS') {
        msg = 'Incorrect User ID / phone or password / PIN. Please try again.';
      }

      throw new Error(msg);
    }

    const data = await res.json();
    // 7F.1H — [SECURITY] Log only sanitized session info; never log credentials or full user objects
    console.log('[login] Server response received — role:', data.role ? '[present]' : '[missing]');

    // 7F.1A.4 — normalise role through auth.js helper before storing
    const rawRole = data.role || (data.user && data.user.role) || 'staff';
    const role    = (typeof normalizeRole === 'function') ? normalizeRole(rawRole) : rawRole;

    // ── Save session ──────────────────────────────────────────────────────
    // 7F.1A.1 — single call to saveSession(); no scattered localStorage.setItem calls
    // saveSession now calls setRestaurantContext internally (7F.1C.1)
    // 7F.1G.4 — saveSession persists the runtime scope from getRuntimeScope(role)
    saveSession(data.token, data.user, role);

    // ── 7F.1G.2 — Platform role post-login handling ───────────────────────
    // platform_admin and platform_staff log in through the standard /api/login
    // endpoint but must NEVER land on any restaurant runtime page.
    // Detect their scope immediately and redirect to the superadmin panel.
    const _isScopeFn = (typeof isPlatformRuntime === 'function') ? isPlatformRuntime : null;
    const _isPlatform = _isScopeFn ? _isScopeFn(role) : false;
    if (_isPlatform) {
      showSuccess('Platform session started — redirecting…');
      setButtonLoading(true, 'Redirecting…');
      setTimeout(() => {
        window.location.href = '../superadmin/superadmin.html';
      }, 400);
      return;
    }

    // ── Map staff profile (Phase 7F.3.3) ──────────────────────────────────
    _mapStaffAfterLogin(data.user);

    // ── Success feedback then redirect ─────────────────────────────────────
    showSuccess('Authenticated — redirecting…');
    setButtonLoading(true, 'Redirecting…');

    // 7F.1A.4 / 7F.1D.5 — redirectByRole from auth.js (single routing source of truth)
    // RuntimeRouteGuard.redirectHome delegates to redirectByRole and also validates scope.
    setTimeout(() => {
      if (typeof RuntimeRouteGuard !== 'undefined') {
        RuntimeRouteGuard.redirectHome('..');
      } else {
        redirectByRole(role);
      }
    }, 400);

  } catch (err) {
    // 7F.1H — Always reset button state to prevent frozen/disabled login button
    setButtonLoading(false);
    const msg = err.message || 'Login failed. Please check your credentials.';
    showError(msg);
    console.warn('[login 7F.1H] Login error caught:', err.name || 'Error');

    const userId2 = (document.getElementById('userId')?.value || '').trim();
    if (!userId2) document.getElementById('userId')?.focus();
    else          document.getElementById('password')?.focus();
  }
}

// ── Staff mapping helper (Phase 7F.3.3) ───────────────────────────────────
function _mapStaffAfterLogin(authUser) {
  if (typeof CurrentStaff === 'undefined') {
    console.log('[LOGIN MAPPING] CurrentStaff not loaded — identity will resolve on next page.');
    return;
  }
  const op = CurrentStaff.resolve(/* force= */ true);
  if (op) {
    console.log('[LOGIN MAPPING] ✅ Operator mapped:', op.name, '(' + op.role + ') source=' + op.source);
  } else {
    console.warn('[LOGIN MAPPING] ⚠️ Could not map operator — will retry on next page load.');
  }
}

// ── Ambient particle system ────────────────────────────────────────────────
(function initParticles() {
  const canvas = document.getElementById('particles-bg');
  if (!canvas) return;

  const ctx = canvas.getContext('2d');

  function resize() {
    canvas.width  = window.innerWidth;
    canvas.height = window.innerHeight;
  }
  resize();
  window.addEventListener('resize', resize, { passive: true });

  const stars = Array.from({ length: 14 }, () => ({
    x:     Math.random() * window.innerWidth,
    y:     Math.random() * window.innerHeight,
    r:     Math.random() * 0.9 + 0.3,
    alpha: Math.random() * 0.22 + 0.06,
    phase: Math.random() * Math.PI * 2,
    speed: Math.random() * 0.0018 + 0.0006,
    hue:   [265, 275, 255, 285][Math.floor(Math.random() * 4)],
  }));

  const glows = Array.from({ length: 4 }, () => ({
    x:     Math.random() * window.innerWidth,
    y:     Math.random() * window.innerHeight,
    r:     Math.random() * 2.5 + 1.2,
    alpha: Math.random() * 0.09 + 0.03,
    phase: Math.random() * Math.PI * 2,
    speed: Math.random() * 0.0012 + 0.0006,
    hue:   270,
  }));

  let frame = 0;

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const t = frame * 0.012;

    stars.forEach(s => {
      const a = s.alpha * (0.5 + 0.5 * Math.sin(t * s.speed * 80 + s.phase));
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${s.hue},60%,78%,${a})`;
      ctx.fill();
    });

    glows.forEach(s => {
      const a = s.alpha * (0.6 + 0.4 * Math.sin(t * s.speed * 50 + s.phase));
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${s.hue},70%,75%,${a})`;
      ctx.fill();
    });

    frame++;
    setTimeout(() => requestAnimationFrame(draw), 36);
  }

  draw();
})();