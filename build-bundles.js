// ═══════════════════════════════════════════════════════════════════════════
//  build-bundles.js — Phase 65.0 Frontend Asset Bundling
//  Place in: frontend/
//  Run with: node build-bundles.js
//
//  Produces 4 bundle files in frontend/assets/js/bundles/:
//    counter.pre-bundle.js
//    counter.post-bundle.js
//    dashboard.pre-bundle.js
//    dashboard.post-bundle.js
//
//  IMPORTANT: Simple concatenation only — NOT module bundling.
//  Files use window.* globals, not ES module imports/exports.
//  Load order is exact — do not reorder.
// ═══════════════════════════════════════════════════════════════════════════

'use strict';

const fs   = require('fs');
const path = require('path');

const BASE   = path.join(__dirname, 'assets', 'js');
const SHARED = path.join(BASE, 'shared');
const PRINT  = path.join(BASE, 'printing');
const TMPL   = path.join(BASE, 'templates');
const OUT    = path.join(BASE, 'bundles');

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

function read(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return '\n\n/* ── ' + path.basename(filePath) + ' ── */\n' + content;
  } catch (e) {
    console.warn('⚠️  MISSING:', filePath);
    return '\n\n/* ── MISSING: ' + path.basename(filePath) + ' ── */\n';
  }
}

function s(name) { return read(path.join(SHARED, name)); }
function p(name) { return read(path.join(PRINT,  name)); }
function t(name) { return read(path.join(TMPL,   name)); }


// ── Strip console.log/info/warn from bundles (Fix 1 — AST-safe) ──────────
function stripConsole(src) {
  const out = [];
  let i = 0, len = src.length;
  while (i < len) {
    // Line comment
    if (src[i] === '/' && src[i+1] === '/') {
      const s = i; while (i < len && src[i] !== '\n') i++;
      out.push(src.slice(s, i)); continue;
    }
    // Block comment
    if (src[i] === '/' && src[i+1] === '*') {
      const s = i; i += 2;
      while (i < len-1 && !(src[i] === '*' && src[i+1] === '/')) i++;
      i += 2; out.push(src.slice(s, i)); continue;
    }
    // Template literal
    if (src[i] === '`') {
      const s = i; i++;
      while (i < len) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '`') { i++; break; }
        i++;
      }
      out.push(src.slice(s, i)); continue;
    }
    // String literal
    if (src[i] === '"' || src[i] === "'") {
      const q = src[i], s = i; i++;
      while (i < len) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i++; break; }
        i++;
      }
      out.push(src.slice(s, i)); continue;
    }
    // console.log / .info / .warn / .debug — skip entire call
    if (src[i] === 'c' && src.startsWith('console.', i)) {
      const m = src.slice(i+8).match(/^(log|info|warn|debug|group|groupEnd)\s*\(/);
      if (m) {
        let j = i + 8 + m[0].length - 1; // at '('
        let depth = 1; j++;
        while (j < len && depth > 0) {
          const c = src[j];
          if (c === '(') { depth++; j++; }
          else if (c === ')') { depth--; j++; }
          else if (c === '"' || c === "'") {
            const q = c; j++;
            while (j < len) { if (src[j]==='\\'){j+=2;continue;} if(src[j]===q){j++;break;} j++; }
          }
          else if (c === '`') {
            j++;
            while (j < len) { if (src[j]==='\\'){j+=2;continue;} if(src[j]==='`'){j++;break;} j++; }
          }
          else if (c === '/' && src[j+1] === '/') { while (j<len && src[j]!=='\n') j++; }
          else if (c === '/' && src[j+1] === '*') { j+=2; while(j<len-1&&!(src[j]==='*'&&src[j+1]==='/'))j++; j+=2; }
          else { j++; }
        }
        if (j < len && src[j] === ';') j++;
        // consume rest of line if only whitespace remains
        while (j < len && (src[j] === ' ' || src[j] === '\t')) j++;
        if (j < len && src[j] === '\n') j++;
        i = j; continue;
      }
    }
    out.push(src[i]); i++;
  }
  return out.join('');
}

// ── Fix empty if/else shells left after console stripping ─────────────────
function fixEmptyConditionals(code) {
  // if (x)   else   } — both branches were console.log, now empty
  code = code.replace(/if \([^{;\n]+\)\s{2,}else\s{2,}\}/g, '}');
  code = code.replace(/\n[ \t]+if \([^)]+\)\s+else\s+\n/g, '\n');
  // ternary ?   :   (both branches removed)
  code = code.replace(/\n[ \t]+\?[ \t]+:[ \t]+\}/g, '\n}');
  code = code.replace(/\n[ \t]+\?[ \t]*\n[ \t]+:[ \t]*\n/g, '\n');
  return code;
}

function processCode(code) {
  return fixEmptyConditionals(stripConsole(code));
}

// ── counter.pre-bundle.js ──────────────────────────────────────────────────
// Exact load order from counter.html — auth.js → customer-intelligence-engine.js
const counterPre = [
  s('auth.js'), s('tenant-ready.js'), s('api.js'),
  s('eventbus.js'), s('broadcast-sync.js'), s('notify.js'),
  s('session-manager.js'), s('offline-queue.js'), s('billing-config-manager.js'),
  p('print-constants.js'), p('width-profiles.js'), p('printer-config.js'), p('print-service.js'),
  t('template-registry.js'), t('classic-template.js'), t('compact-template.js'),
  t('modern-template.js'), t('hotel-template.js'), t('template-renderer.js'),
  s('print-helpers.js'), s('theme-helpers.js'), s('table-session-manager.js'),
  s('role-registry.js'), s('role-priority.js'), s('staff-manager.js'),
  s('discount-permissions.js'), s('discount-override-ui.js'), s('ui-visibility.js'),
  s('current-staff.js'), s('operator-chip.js'),
  s('permissions.js'), s('role-permission-map.js'),
  s('permission-engine.js'), s('permission-sync.js'),
  s('runtime-role-context.js'), s('runtime-route-guard.js'),
  s('item-schema.js'), s('pricing-engine.js'), s('availability-engine.js'),
  s('seat-cart-engine.js'), s('invoice-lifecycle-manager.js'), s('order-lifecycle-engine.js'),
  s('kot-runtime.js'), s('kot-permission-guard.js'), s('thermal-print-runtime.js'),
  s('print-sequence-manager.js'), s('payment-lifecycle-engine.js'), s('customer-intelligence-engine.js'),
].join('');

fs.writeFileSync(path.join(OUT, 'counter.pre-bundle.js'), processCode(counterPre));
console.log('✅ counter.pre-bundle.js written');

// ── counter.post-bundle.js ─────────────────────────────────────────────────
// Loads after counter.js — uses counter.js globals
const counterPost = [
  s('analytics-hooks.js'), s('activity-logger.js'), s('discount-audit-pipeline.js'),
  s('discount-runtime.js'), s('modifier-popup.js'),
  s('table-draft-sync.js'),
].join('');

fs.writeFileSync(path.join(OUT, 'counter.post-bundle.js'), processCode(counterPost));
console.log('✅ counter.post-bundle.js written');

// ── dashboard.pre-bundle.js ────────────────────────────────────────────────
// Exact load order from dashboard.html — auth.js → payment-lifecycle-engine.js
const dashboardPre = [
  s('auth.js'), s('tenant-ready.js'), s('api.js'),
  s('eventbus.js'), s('broadcast-sync.js'), s('notify.js'),
  s('billing-config-manager.js'),
  p('print-constants.js'), p('width-profiles.js'), p('printer-config.js'), p('print-service.js'),
  t('template-registry.js'), t('classic-template.js'), t('compact-template.js'),
  t('modern-template.js'), t('hotel-template.js'), t('template-renderer.js'),
  s('print-helpers.js'), s('theme-helpers.js'), s('session-manager.js'),
  s('role-registry.js'), s('role-priority.js'), s('permissions.js'),
  s('role-permission-map.js'), s('permission-engine.js'), s('permission-sync.js'),
  s('ui-visibility.js'), s('runtime-role-context.js'), s('runtime-route-guard.js'),
  s('dashboard-permission-guard.js'), s('kot-permission-guard.js'),
  s('invoice-lifecycle-manager.js'), s('invoice-ledger-manager.js'),
  s('global-order-search-manager.js'), s('order-invoice-link-engine.js'),
  s('payment-lifecycle-engine.js'),
].join('');

fs.writeFileSync(path.join(OUT, 'dashboard.pre-bundle.js'), processCode(dashboardPre));
console.log('✅ dashboard.pre-bundle.js written');

// ── dashboard.post-bundle.js ───────────────────────────────────────────────
// Loads after dashboard.js
const dashboardPost = [
  s('offline-queue.js'), s('window-controls.js'),
].join('');

fs.writeFileSync(path.join(OUT, 'dashboard.post-bundle.js'), processCode(dashboardPost));
console.log('✅ dashboard.post-bundle.js written');


// ── table.pre-bundle.js ────────────────────────────────────────────────────
// Replaces 13 individual script tags in table.html
// FIX 7F.1D.FIX4 — Added runtime-role-context.js + runtime-route-guard.js so
// table page enforces PAGE_ROLES properly (was only doing a bare token check before)
// permissions.js + role-permission-map.js + ui-visibility.js added for full parity
const tablePre = [
  s('auth.js'), s('api.js'),
  s('eventbus.js'), s('broadcast-sync.js'), s('notify.js'),
  s('session-manager.js'), s('table-session-manager.js'),
  s('staff-manager.js'), s('role-registry.js'), s('role-priority.js'),
  s('current-staff.js'), s('permissions.js'), s('role-permission-map.js'),
  s('permission-engine.js'), s('ui-visibility.js'),
  s('runtime-role-context.js'), s('runtime-route-guard.js'),
  s('table-manager.js'), s('waiter-manager.js'), s('table-draft-sync.js'),
].join('');

fs.writeFileSync(path.join(OUT, 'table.pre-bundle.js'), tablePre);
console.log('✅ table.pre-bundle.js written');

console.log('\n🎉 All bundles written to:', OUT);