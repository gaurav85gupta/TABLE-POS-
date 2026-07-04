// ═══════════════════════════════════════════════════════════════════════════
//  shared/api.js — Centralized API utility layer for TableFlow
//  Loaded AFTER shared/auth.js (depends on getToken, getSaToken, TF_API_BASE)
//
//  Provides:
//    tfApiBase()          — resolve the correct backend base URL
//    tfAuthHeaders()      — standard auth + content-type headers (user token)
//    tfSaHeaders()        — standard auth headers using superadmin token
//    tfGet(url)           — authenticated GET fetch
//    tfPost(url, body)    — authenticated POST fetch
//    tfPatch(url, body)   — authenticated PATCH fetch
//    tfDelete(url)        — authenticated DELETE fetch
//    tfHandleResponse(res)— parse JSON + throw on non-ok
//    saGet(path)          — superadmin-authenticated GET (path relative to API base)
//    saPost(path, body)   — superadmin-authenticated POST
//    saPatch(path, body)  — superadmin-authenticated PATCH
//    saDelete(path)       — superadmin-authenticated DELETE
//
//  Design rules:
//    • Zero business logic — infrastructure only
//    • No rendering, no routing, no workflow code
//    • All existing function names in other files are preserved
//    • Gracefully falls back when auth.js helpers are absent
//    • Never throws synchronously — all errors surface via rejected Promises
// ═══════════════════════════════════════════════════════════════════════════

// ─── Base URL resolution ──────────────────────────────────────────────────────
// Mirrors the BACKEND_URL / API computation already in dashboard.js and
// superadmin.js so every module resolves the same base consistently.
//
// FIX (deployment): the frontend is hosted on GitHub Pages
// (https://gaurav85gupta.github.io/TABLE-POS-/), which is a STATIC host with
// no backend of its own. The old code returned window.location.origin, which
// pointed API calls back at github.io itself — there's no server there, so
// every request failed. The live backend actually lives on Render, so we
// point directly at it.
function tfApiBase() {
  if (typeof TF_API_BASE !== 'undefined' && TF_API_BASE) return TF_API_BASE;
  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return 'http://localhost:3000';
  }
  return 'https://backend-android-mozh.onrender.com';
}

// ─── Token retrieval helpers ──────────────────────────────────────────────────
// Delegates to shared/auth.js when available; falls back to direct localStorage
// reads so this file works even if auth.js loads in a different order.
function _tfToken() {
  if (typeof getToken === 'function') return getToken();
  return (
    localStorage.getItem('tf_token') ||
    localStorage.getItem('authToken') ||
    localStorage.getItem('token') ||
    ''
  );
}

function _tfSaToken() {
  if (typeof getSaToken === 'function') return getSaToken();
  return (
    localStorage.getItem('sa_token') ||
    localStorage.getItem('superadmin_token') ||
    null
  );
}

// ─── Header builders ──────────────────────────────────────────────────────────

/**
 * Standard headers for authenticated user requests.
 * Includes Content-Type so callers don't need to repeat it.
 */
function tfAuthHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + _tfToken(),
  };
}

/**
 * Headers for superadmin-authenticated requests.
 * Uses sa_token; Content-Type included for POST/PATCH convenience.
 */
function tfSaHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + (_tfSaToken() || ''),
  };
}

// ─── Response handler ─────────────────────────────────────────────────────────

/**
 * Parse a fetch Response as JSON and throw a descriptive Error on non-ok.
 * Returns the parsed data object on success.
 *
 * Usage:
 *   const data = await tfHandleResponse(res);
 */
async function tfHandleResponse(res) {
  let data;
  try {
    data = await res.json();
  } catch (_) {
    data = {};
  }
  if (!res.ok) {
    const msg = (data && data.message) ? data.message : ('HTTP ' + res.status);
    throw new Error(msg);
  }
  return data;
}

// ─── User-authenticated fetch wrappers ────────────────────────────────────────
// These use the current user's tf_token.  All paths must be absolute URLs.

/**
 * Authenticated GET request.
 * @param {string} url  Absolute URL
 * @returns {Promise<Response>}
 */
function tfGet(url) {
  return fetch(url, {
    method: 'GET',
    headers: tfAuthHeaders(),
  });
}

/**
 * Authenticated POST request with JSON body.
 * @param {string} url
 * @param {object} body  Will be JSON-serialised
 * @returns {Promise<Response>}
 */
function tfPost(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: tfAuthHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Authenticated PATCH request with JSON body.
 * @param {string} url
 * @param {object} body  Will be JSON-serialised
 * @returns {Promise<Response>}
 */
function tfPatch(url, body) {
  return fetch(url, {
    method: 'PATCH',
    headers: tfAuthHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Authenticated DELETE request.
 * @param {string} url
 * @returns {Promise<Response>}
 */
function tfDelete(url) {
  return fetch(url, {
    method: 'DELETE',
    headers: tfAuthHeaders(),
  });
}

// ─── Superadmin fetch wrappers ────────────────────────────────────────────────
// These accept a path relative to tfApiBase() and use the sa_token.
// They mirror the apiGet / apiPost / apiPatch helpers that currently live
// inside superadmin.js, extracted here so they can be reused safely.

/**
 * Superadmin-authenticated GET.
 * @param {string} path  e.g. '/admin/restaurants'
 * @returns {Promise<Response>}
 */
function saGet(path) {
  return fetch(tfApiBase() + path, {
    method: 'GET',
    headers: tfSaHeaders(),
  });
}

/**
 * Superadmin-authenticated POST.
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
function saPost(path, body) {
  return fetch(tfApiBase() + path, {
    method: 'POST',
    headers: tfSaHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Superadmin-authenticated PATCH.
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
function saPatch(path, body) {
  return fetch(tfApiBase() + path, {
    method: 'PATCH',
    headers: tfSaHeaders(),
    body: JSON.stringify(body),
  });
}

/**
 * Superadmin-authenticated DELETE.
 * @param {string} path
 * @returns {Promise<Response>}
 */
function saDelete(path) {
  return fetch(tfApiBase() + path, {
    method: 'DELETE',
    headers: tfSaHeaders(),
  });
}

// ─── Expose on window for non-module scripts ──────────────────────────────────
// All functions are assigned to window so they are accessible globally,
// matching the pattern used by auth.js and all existing dashboard scripts.
window.tfApiBase       = tfApiBase;
window.tfAuthHeaders   = tfAuthHeaders;
window.tfSaHeaders     = tfSaHeaders;
window.tfHandleResponse = tfHandleResponse;
window.tfGet           = tfGet;
window.tfPost          = tfPost;
window.tfPatch         = tfPatch;
window.tfDelete        = tfDelete;
window.saGet           = saGet;
window.saPost          = saPost;
window.saPatch         = saPatch;
window.saDelete        = saDelete;
