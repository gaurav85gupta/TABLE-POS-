// ── Auth + Role Guard (7F.RUNTIMEFIX) ─────────────────────────
// Must run before rendering. If no session → login.
// Only admin / restaurant / manager / owner roles may access services.
// All staff-level roles (waiter, cashier, kitchen) → redirected to their runtime.
// Superadmin → superadmin panel.
// Delegates to RuntimeRouteGuard when available; inline fallback otherwise.
(function(){
  var token = getToken();
  var role  = (getRole() || '').toLowerCase().trim();
  if(!token){
    redirectToLogin();
    return;
  }

  // 7F.RUNTIMEFIX.2 — Staff roles must never land on services.
  // Redirect each to their correct runtime landing page.
  var STAFF_REDIRECTS = {
    'waiter'   : '../table/table.html',
    'staff'    : '../table/table.html',
    'cashier'  : '../counter/counter.html',
    'kitchen'  : '../kitchen/kitchen.html',
  };

  if (STAFF_REDIRECTS[role]) {
    console.warn('[Services Guard 7F.RUNTIMEFIX.2] Staff role "' + role + '" blocked from services — redirecting to', STAFF_REDIRECTS[role]);
    window.location.replace(STAFF_REDIRECTS[role]);
    return;
  }

  if(role === 'superadmin' || role === 'platform_admin' || role === 'platform_staff'){
    window.location.replace('../superadmin/superadmin.html');
    return;
  }

  // Allowed: admin, restaurant, manager, owner → continue
  console.log('[Services Guard 7F.RUNTIMEFIX] Access granted — role:', role);
})();

// ── Role-based UI control ──────────────────────────────────
const role = (getRole() || '').toLowerCase().trim();
const grid = document.getElementById('cardsGrid');

// Show logged-in user name in footer
(function(){
  try {
    const u = getUser() || {};
    const name = u.userId || u.email || u.restaurant_name || 'Owner';
    const roleLabel = role === 'admin' ? 'Admin' : role === 'restaurant' ? 'Owner' : 'User';
    document.getElementById('footer-user').textContent = name + ' · ' + roleLabel;
  } catch(e){}
})();

// 7F.RUNTIMEFIX.3 — UI visibility: hide intelligence for manager
if (role === 'manager') {
  var intelCard = document.getElementById('card-intelligence');
  if (intelCard) intelCard.style.display = 'none';
}

// Apply runtime-route-guard nav visibility if available
if (typeof RuntimeRouteGuard !== 'undefined') {
  RuntimeRouteGuard.guardNav();
}

// ── Navigation with ripple ─────────────────────────────────
function navigate(url) {
  window.location.href = url;
}

// ── Ripple effect on card click ────────────────────────────
document.querySelectorAll('.card').forEach(card => {
  card.addEventListener('click', function(e) {
    const rect = card.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const x = e.clientX - rect.left - size / 2;
    const y = e.clientY - rect.top  - size / 2;
    const ripple = document.createElement('span');
    ripple.className = 'ripple';
    ripple.style.cssText = `width:${size}px;height:${size}px;left:${x}px;top:${y}px`;
    card.appendChild(ripple);
    ripple.addEventListener('animationend', () => ripple.remove());
  });
});

// ── Phase 4A: save workspace so Electron restart can return here ──────────
// 'services' is a separate HTML page — NOT a dashboard tab.
// autoLoginCheck() in login.html reads this and navigates directly to
// services.html instead of the default role-based redirect.
(function () {
  if (typeof TFSession !== 'undefined' && TFSession.saveWorkspace) {
    TFSession.saveWorkspace('services');
    console.log('[Phase4A] Workspace saved → services');
  } else {
    console.warn('[Phase4A] session-manager.js not loaded — services workspace not saved.');
  }
})();