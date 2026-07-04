// ═══════════════════════════════════════════════════════════════════════════
//  shared/notify.js — TableFlow Centralized Notification Manager
//  Phase 6C.1 — Frontend Foundation
//
//  Depends on: shared/eventbus.js  (must load first)
//
//  Architecture:
//    eventBus.emit('PRINTER_ERROR') →
//      NotifyManager listens →
//        TFToast.show()  +  TFSound.play()  +  TFLog.record()
//
//  Three sub-systems exposed on window:
//    TFToast   — visual stacked toast notifications
//    TFSound   — lightweight Web Audio + URL sound alerts
//    TFLog     — in-memory structured event log (queryable)
//    notify    — convenience wrapper: notify.success/error/warning/info()
//
//  Design rules:
//    • Zero business logic — presentation + audio + logging only
//    • Works on dashboard, kitchen, intelligence pages without modification
//    • Gracefully degrades when eventbus.js not loaded (direct call still works)
//    • No external dependencies beyond browser Web Audio API
//    • All console output prefixed for easy filtering: [Toast] [Sound] [Notify]
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ─── 1. TOAST SYSTEM ──────────────────────────────────────────────────────
  // Stacked, auto-dismissing, animated toast notifications.
  // Renders its own container into <body> on first use.

  var TFToast = (function () {
    var _container = null;
    var _queue     = [];
    var _MAX       = 5;          // max toasts visible at once
    var _DEFAULT_DURATION = 4000; // ms

    var _ICONS = {
      success: '✦',
      error:   '✖',
      warning: '⚑',
      info:    '◈',
    };

    // Per-type design tokens — color, accent glow, left-bar colour
    var _THEME = {
      success: { accent: '#00ffb4', glow: 'rgba(0,255,180,0.20)', bar: '#00ffb4', iconBg: 'rgba(0,255,180,0.12)', iconColor: '#00ffb4' },
      error:   { accent: '#ff4d6d', glow: 'rgba(255,77,109,0.20)', bar: '#ff4d6d', iconBg: 'rgba(255,77,109,0.12)', iconColor: '#ff4d6d' },
      warning: { accent: '#ffbe0b', glow: 'rgba(255,190,11,0.20)', bar: '#ffbe0b', iconBg: 'rgba(255,190,11,0.12)', iconColor: '#ffbe0b' },
      info:    { accent: '#7b8cff', glow: 'rgba(123,140,255,0.20)', bar: '#7b8cff', iconBg: 'rgba(123,140,255,0.12)', iconColor: '#7b8cff' },
    };

    // Inject container + keyframe CSS once
    function _ensureContainer() {
      if (_container) return;

      if (!document.getElementById('tf-toast-style')) {
        var style = document.createElement('style');
        style.id = 'tf-toast-style';
        style.textContent = [
          /* ── Keyframes ── */
          '@keyframes tf-slide-in{',
          '  from{transform:translateX(calc(100% + 24px));opacity:0;filter:blur(4px)}',
          '  to{transform:translateX(0);opacity:1;filter:blur(0)}',
          '}',
          '@keyframes tf-fade-out{',
          '  from{transform:translateX(0);opacity:1;filter:blur(0)}',
          '  to{transform:translateX(calc(100% + 24px));opacity:0;filter:blur(4px)}',
          '}',
          '@keyframes tf-progress{from{width:100%}to{width:0%}}',
          '@keyframes tf-glow-pulse{',
          '  0%,100%{box-shadow:0 0 0 0 var(--tf-glow),0 16px 40px rgba(0,0,0,0.55)}',
          '  50%{box-shadow:0 0 18px 2px var(--tf-glow),0 16px 40px rgba(0,0,0,0.55)}',
          '}',

          /* ── Container ── */
          '.tf-toast-container{',
          '  position:fixed;',
          '  top:20px;',
          '  right:20px;',
          '  z-index:999999;',
          '  display:flex;',
          '  flex-direction:column;',
          '  gap:12px;',
          '  pointer-events:none;',
          '  width:360px;',
          '  max-width:calc(100vw - 32px);',
          '}',

          /* ── Toast card ── */
          '.tf-toast{',
          '  position:relative;',
          '  display:flex;',
          '  align-items:flex-start;',
          '  gap:12px;',
          '  padding:14px 14px 18px 0;',
          '  border-radius:16px;',
          '  background:rgba(10,11,22,0.93);',
          '  border:1px solid var(--tf-accent-dim,rgba(0,255,180,0.18));',
          '  border-left:3px solid var(--tf-bar,#00ffb4);',
          '  backdrop-filter:blur(28px) saturate(1.8);',
          '  -webkit-backdrop-filter:blur(28px) saturate(1.8);',
          '  box-shadow:',
          '    0 0 0 0 var(--tf-glow),',
          '    0 16px 40px rgba(0,0,0,0.55),',
          '    inset 0 1px 0 rgba(255,255,255,0.04);',
          '  pointer-events:all;',
          '  cursor:pointer;',
          '  overflow:hidden;',
          '  font-family:"Plus Jakarta Sans",system-ui,sans-serif;',
          '  animation:tf-slide-in 0.32s cubic-bezier(0.22,1,0.36,1) both,',
          '            tf-glow-pulse 2.8s ease-in-out 0.4s infinite;',
          '}',
          '.tf-toast.tf-dismissing{',
          '  animation:tf-fade-out 0.26s cubic-bezier(0.55,0,1,0.45) forwards;',
          '  pointer-events:none;',
          '}',

          /* ── Accent left pip (visual reinforcement) ── */
          '.tf-toast::before{',
          '  content:"";',
          '  position:absolute;',
          '  left:0;top:20%;bottom:20%;',
          '  width:3px;',
          '  background:var(--tf-bar,#00ffb4);',
          '  border-radius:0 3px 3px 0;',
          '  filter:blur(1px);',
          '  opacity:0.7;',
          '}',

          /* ── Progress bar (auto-dismiss timer) ── */
          '.tf-toast-progress{',
          '  position:absolute;',
          '  bottom:0;left:0;right:0;',
          '  height:2px;',
          '  background:var(--tf-bar,#00ffb4);',
          '  opacity:0.5;',
          '  transform-origin:left;',
          '  border-radius:0 0 16px 16px;',
          '}',

          /* ── Icon bubble ── */
          '.tf-toast-icon-wrap{',
          '  display:flex;',
          '  align-items:center;',
          '  justify-content:center;',
          '  width:36px;',
          '  height:36px;',
          '  border-radius:10px;',
          '  background:var(--tf-icon-bg,rgba(0,255,180,0.12));',
          '  border:1px solid var(--tf-accent-dim,rgba(0,255,180,0.18));',
          '  flex-shrink:0;',
          '  margin-left:14px;',
          '  margin-top:1px;',
          '}',
          '.tf-toast-icon{',
          '  font-size:15px;',
          '  line-height:1;',
          '  color:var(--tf-icon-color,#00ffb4);',
          '  font-style:normal;',
          '}',

          /* ── Body ── */
          '.tf-toast-body{flex:1;min-width:0;padding-right:4px}',
          '.tf-toast-title{',
          '  font-size:13px;',
          '  font-weight:700;',
          '  color:#ffffff;',
          '  line-height:1.35;',
          '  letter-spacing:0.1px;',
          '}',
          '.tf-toast-msg{',
          '  font-size:12px;',
          '  color:rgba(255,255,255,0.62);',
          '  margin-top:3px;',
          '  line-height:1.5;',
          '  word-break:break-word;',
          '}',
          '.tf-toast-time{',
          '  font-size:10px;',
          '  color:rgba(255,255,255,0.28);',
          '  margin-top:5px;',
          '  font-family:"JetBrains Mono",monospace;',
          '  letter-spacing:0.3px;',
          '}',

          /* ── Close button ── */
          '.tf-toast-close{',
          '  font-size:13px;',
          '  color:rgba(255,255,255,0.30);',
          '  background:none;',
          '  border:none;',
          '  cursor:pointer;',
          '  padding:4px 6px;',
          '  line-height:1;',
          '  flex-shrink:0;',
          '  margin-top:-1px;',
          '  margin-right:8px;',
          '  border-radius:6px;',
          '  transition:color 0.18s,background 0.18s;',
          '}',
          '.tf-toast-close:hover{',
          '  color:#ffffff;',
          '  background:rgba(255,255,255,0.08);',
          '}',

          /* ── Mobile ── */
          '@media(max-width:480px){',
          '  .tf-toast-container{',
          '    top:auto;',
          '    bottom:16px;',
          '    right:12px;',
          '    left:12px;',
          '    width:auto;',
          '    max-width:100%;',
          '  }',
          '  @keyframes tf-slide-in{',
          '    from{transform:translateY(calc(100% + 16px));opacity:0;filter:blur(4px)}',
          '    to{transform:translateY(0);opacity:1;filter:blur(0)}',
          '  }',
          '  @keyframes tf-fade-out{',
          '    from{transform:translateY(0);opacity:1}',
          '    to{transform:translateY(calc(100% + 16px));opacity:0}',
          '  }',
          '}',
        ].join('');
        document.head.appendChild(style);
      }

      _container = document.createElement('div');
      _container.className = 'tf-toast-container';
      _container.setAttribute('aria-live', 'polite');
      _container.setAttribute('role', 'region');
      _container.setAttribute('aria-label', 'Notifications');
      document.body.appendChild(_container);
      console.log('[Toast] Container injected into DOM.');
    }

    // Format a timestamp as HH:MM:SS
    function _fmtTime(d) {
      return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    // Dismiss (animate out then remove)
    function _dismiss(el) {
      if (el.dataset.dismissed) return;
      el.dataset.dismissed = '1';
      el.classList.add('tf-dismissing');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 240);
    }

    /**
     * Show a toast notification.
     * @param {object} opts
     * @param {string}  opts.type     — 'success'|'error'|'warning'|'info'
     * @param {string}  opts.title    — bold heading
     * @param {string}  [opts.message]— optional body text
     * @param {number}  [opts.duration] — ms before auto-dismiss (0 = never)
     */
    function show(opts) {
      opts = opts || {};
      var type     = opts.type     || 'info';
      var title    = opts.title    || '';
      var message  = opts.message  || '';
      var duration = (opts.duration !== undefined) ? opts.duration : _DEFAULT_DURATION;
      var theme    = _THEME[type]  || _THEME.info;
      var icon     = _ICONS[type]  || _ICONS.info;
      var now      = new Date();

      _ensureContainer();

      // Trim queue if at max
      var existing = _container.querySelectorAll('.tf-toast:not(.tf-dismissing)');
      if (existing.length >= _MAX) {
        _dismiss(existing[0]);
      }

      var toast = document.createElement('div');
      toast.className = 'tf-toast';
      // Apply per-type CSS custom properties
      toast.style.setProperty('--tf-bar',        theme.bar);
      toast.style.setProperty('--tf-glow',       theme.glow);
      toast.style.setProperty('--tf-accent-dim', theme.glow);
      toast.style.setProperty('--tf-icon-bg',    theme.iconBg);
      toast.style.setProperty('--tf-icon-color', theme.iconColor);

      toast.innerHTML = [
        '<div class="tf-toast-icon-wrap">',
          '<span class="tf-toast-icon">' + icon + '</span>',
        '</div>',
        '<div class="tf-toast-body">',
          '<div class="tf-toast-title">' + _esc(title) + '</div>',
          message ? '<div class="tf-toast-msg">' + _esc(message) + '</div>' : '',
          '<div class="tf-toast-time">' + _fmtTime(now) + '</div>',
        '</div>',
        '<button class="tf-toast-close" aria-label="Close">✕</button>',
        // Progress bar (only when auto-dismiss is active)
        duration > 0
          ? '<div class="tf-toast-progress" style="animation:tf-progress ' + duration + 'ms linear forwards"></div>'
          : '',
      ].join('');

      // Dismiss on click anywhere on toast
      toast.addEventListener('click', function () { _dismiss(toast); });

      _container.appendChild(toast);
      console.log('[Toast] ' + type.toUpperCase() + ': ' + title + (message ? ' — ' + message : ''));

      if (duration > 0) {
        setTimeout(function () { _dismiss(toast); }, duration);
      }
    }

    // HTML entity escaper
    function _esc(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    return { show: show };
  }());


  // ─── 2. SOUND SYSTEM ──────────────────────────────────────────────────────
  // Uses Web Audio API for synthesized tones (zero network requests).
  // Falls back to HTMLAudio URLs for kitchen compatibility.

  var TFSound = (function () {
    var _ctx      = null;
    var _muted    = false;
    var _unlocked = false;  // true after first user gesture unlocks AudioContext

    // ── Unlock AudioContext on first user gesture ──────────────────────────
    // Chrome/Edge autoplay policy: AudioContext created before a user gesture
    // starts in 'suspended' state and logs a warning. Fix: create the context
    // lazily on first interaction, then keep it alive for the session.
    function _unlockAudio() {
      if (_unlocked) return;
      _unlocked = true;
      // Remove listeners — only need to run once
      document.removeEventListener('click',      _unlockAudio, true);
      document.removeEventListener('touchstart', _unlockAudio, true);
      document.removeEventListener('keydown',    _unlockAudio, true);
      // If context already exists and is suspended, resume it
      if (_ctx && _ctx.state === 'suspended') {
        _ctx.resume().catch(function () {});
      }
    }
    document.addEventListener('click',      _unlockAudio, true);
    document.addEventListener('touchstart', _unlockAudio, true);
    document.addEventListener('keydown',    _unlockAudio, true);

    // Sound profile definitions: [frequency_hz, duration_sec, type]
    var _PROFILES = {
      ORDER_CREATED:   [[880, 0.08, 'sine'], [0, 0.05], [1100, 0.1, 'sine']],
      ORDER_PREPARED:  [[660, 0.06, 'sine'], [880, 0.06, 'sine'], [1100, 0.12, 'sine']],
      ORDER_CANCELLED: [[440, 0.15, 'sawtooth']],
      PAYMENT_SUCCESS: [[880, 0.07, 'sine'], [0, 0.03], [1100, 0.07, 'sine'], [0, 0.03], [1320, 0.1, 'sine']],
      PAYMENT_FAILURE: [[300, 0.2, 'sawtooth'], [0, 0.05], [250, 0.2, 'sawtooth']],
      PRINTER_ERROR:   [[350, 0.1, 'square'], [0, 0.08], [350, 0.1, 'square'], [0, 0.08], [350, 0.1, 'square']],
      PRINTER_SUCCESS: [[660, 0.08, 'sine'], [880, 0.1, 'sine']],
      SYNC_FAILURE:    [[440, 0.1, 'triangle'], [0, 0.05], [380, 0.15, 'triangle']],
      SYNC_OFFLINE:    [[300, 0.2, 'triangle']],
      KDS_NEW_ORDER:   [[880, 0.08, 'sine'], [0, 0.04], [1100, 0.08, 'sine']],
      KDS_ORDER_LATE:  [[350, 0.1, 'square'], [0, 0.06], [350, 0.1, 'square'], [0, 0.06], [500, 0.12, 'square']],
      warning:         [[440, 0.1, 'triangle'], [0, 0.05], [440, 0.1, 'triangle']],
      error:           [[300, 0.15, 'sawtooth'], [0, 0.05], [280, 0.15, 'sawtooth']],
      success:         [[880, 0.08, 'sine'], [1100, 0.12, 'sine']],
      info:            [[660, 0.08, 'sine']],
    };

    function _getCtx() {
      // Do not create AudioContext before user gesture — browser will warn and
      // the context starts suspended anyway. Wait until _unlocked = true.
      if (!_unlocked) return null;
      if (_ctx) return _ctx;
      try {
        _ctx = new (global.AudioContext || global.webkitAudioContext)();
      } catch (e) {
        console.warn('[Sound] Web Audio API not available:', e.message);
        _ctx = null;
      }
      return _ctx;
    }

    /**
     * Play a named sound profile.
     * @param {string} profileName — key in _PROFILES or a TF_EVENTS event name
     */
    function play(profileName) {
      if (_muted) {
        console.log('[Sound] Muted — skipping play("' + profileName + '")');
        return;
      }

      var ctx = _getCtx();
      if (!ctx) return;  // no context yet (pre-gesture) — sound silently skipped

      // Resume if suspended (e.g. tab was backgrounded)
      if (ctx.state === 'suspended') {
        ctx.resume().catch(function () {});
      }

      var profile = _PROFILES[profileName];
      if (!profile) {
        console.warn('[Sound] Unknown profile "' + profileName + '" — using "info" fallback');
        profile = _PROFILES.info;
      }

      console.log('[Sound] Playing "' + profileName + '"');

      var time = ctx.currentTime;
      profile.forEach(function (step) {
        var freq = step[0], dur = step[1], waveType = step[2] || 'sine';
        if (freq === 0) { time += dur; return; } // silence gap

        try {
          var osc  = ctx.createOscillator();
          var gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);

          osc.type      = waveType;
          osc.frequency.setValueAtTime(freq, time);

          gain.gain.setValueAtTime(0.001, time);
          gain.gain.exponentialRampToValueAtTime(0.22, time + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.001, time + dur);

          osc.start(time);
          osc.stop(time + dur + 0.01);
        } catch (e) {
          console.warn('[Sound] Oscillator error:', e.message);
        }

        time += dur;
      });
    }

    /** Mute all sounds. */
    function mute()   { _muted = true;  console.log('[Sound] Muted.'); }
    /** Unmute sounds. */
    function unmute() { _muted = false; console.log('[Sound] Unmuted.'); }
    /** Toggle mute state. @returns {boolean} new muted state */
    function toggle() { if (_muted) unmute(); else mute(); return _muted; }
    /** @returns {boolean} */
    function isMuted() { return _muted; }

    return { play: play, mute: mute, unmute: unmute, toggle: toggle, isMuted: isMuted };
  }());


  // ─── 3. CENTRALIZED LOG ──────────────────────────────────────────────────
  // In-memory ring buffer of recent events. Queryable. Never persisted.

  var TFLog = (function () {
    var _records = [];
    var _MAX_RECORDS = 200;

    /**
     * Record a log entry.
     * @param {string} source  — subsystem tag e.g. 'EventBus', 'Toast', 'Sound'
     * @param {string} level   — 'info'|'success'|'warning'|'error'
     * @param {string} message
     * @param {*}      [data]
     */
    function record(source, level, message, data) {
      var entry = {
        ts:      new Date().toISOString(),
        source:  source,
        level:   level,
        message: message,
        data:    data !== undefined ? data : null,
      };
      _records.push(entry);
      if (_records.length > _MAX_RECORDS) _records.shift();

      var prefix = '[' + source + ']';
      var msg    = prefix + ' ' + message;
      if (level === 'error')   console.error('[Notify]' + msg, data !== undefined ? data : '');
      else if (level === 'warning') console.warn('[Notify]' + msg, data !== undefined ? data : '');
      else                     console.log('[Notify]'  + msg, data !== undefined ? data : '');
    }

    /**
     * Return all log records, optionally filtered.
     * @param {object} [filter] — { level?, source? }
     * @returns {Array}
     */
    function get(filter) {
      if (!filter) return _records.slice();
      return _records.filter(function (r) {
        if (filter.level  && r.level  !== filter.level)  return false;
        if (filter.source && r.source !== filter.source) return false;
        return true;
      });
    }

    /** Clear all records. */
    function clear() { _records = []; }

    return { record: record, get: get, clear: clear };
  }());


  // ─── 4. NOTIFICATION MANAGER ──────────────────────────────────────────────
  // Wires eventBus events to Toast + Sound + Log.
  // Also exposes a direct notify.success/error/warning/info() API.

  var notify = (function () {

    /**
     * Core notification dispatcher.
     * @param {string} type    — 'success'|'error'|'warning'|'info'
     * @param {string} title
     * @param {string} [message]
     * @param {object} [opts]  — { sound?, duration?, data? }
     */
    function _dispatch(type, title, message, opts) {
      opts = opts || {};

      // 1. Log
      TFLog.record('Notify', type, title + (message ? ': ' + message : ''), opts.data);

      // 2. Toast
      TFToast.show({
        type:     type,
        title:    title,
        message:  message || '',
        duration: opts.duration,
      });

      // 3. Sound (use override profile or fall back to severity type)
      var soundProfile = opts.sound !== undefined ? opts.sound : type;
      if (soundProfile) TFSound.play(soundProfile);
    }

    function success(title, message, opts) { _dispatch('success', title, message, opts); }
    function error(title, message, opts)   { _dispatch('error',   title, message, opts); }
    function warning(title, message, opts) { _dispatch('warning', title, message, opts); }
    function info(title, message, opts)    { _dispatch('info',    title, message, opts); }

    return { success: success, error: error, warning: warning, info: info, _dispatch: _dispatch };
  }());


  // ─── 5. EVENT BUS → NOTIFICATION WIRING ──────────────────────────────────
  // Each TF_EVENTS entry maps to a notification.
  // This is the ONLY place that binds UI effects to event names.
  // Future code: just eventBus.emit('PRINTER_ERROR') — no other changes needed.

  function _wireEventBus() {
    if (typeof global.eventBus === 'undefined') {
      console.warn('[Notify] eventbus.js not loaded — event-driven notifications disabled. Direct notify.* calls still work.');
      return;
    }

    var bus    = global.eventBus;
    var EV     = global.TF_EVENTS || {};

    // ── Order events ────────────────────────────────────────────────────────
    bus.on(EV.ORDER_CREATED || 'ORDER_CREATED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success('New Order' + id, payload && payload.table ? 'Table ' + payload.table : undefined, { sound: 'ORDER_CREATED', data: payload });
    });

    bus.on(EV.ORDER_UPDATED || 'ORDER_UPDATED', function (payload) {
      notify.info('Order Updated', payload && payload.status ? 'Status → ' + payload.status : undefined, { sound: false, data: payload });
    });

    bus.on(EV.ORDER_PREPARED || 'ORDER_PREPARED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success('Order Prepared' + id, 'Ready for pickup / serving', { sound: 'ORDER_PREPARED', data: payload });
    });

    bus.on(EV.ORDER_CANCELLED || 'ORDER_CANCELLED', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.warning('Order Cancelled' + id, undefined, { sound: 'ORDER_CANCELLED', data: payload });
    });

    // ── Payment events ───────────────────────────────────────────────────────
    bus.on(EV.PAYMENT_SUCCESS || 'PAYMENT_SUCCESS', function (payload) {
      var amt = (payload && payload.amount) ? '₹' + payload.amount : undefined;
      notify.success('Payment Received', amt, { sound: 'PAYMENT_SUCCESS', data: payload });
    });

    bus.on(EV.PAYMENT_FAILURE || 'PAYMENT_FAILURE', function (payload) {
      notify.error('Payment Failed', payload && payload.reason ? payload.reason : 'Please retry or use cash.', { sound: 'PAYMENT_FAILURE', data: payload });
    });

    // ── Printer events ───────────────────────────────────────────────────────
    bus.on(EV.PRINTER_ERROR || 'PRINTER_ERROR', function (payload) {
      notify.error('Printer Error', payload && payload.message ? payload.message : 'Check printer connection.', { sound: 'PRINTER_ERROR', duration: 8000, data: payload });
    });

    bus.on(EV.PRINTER_SUCCESS || 'PRINTER_SUCCESS', function (payload) {
      notify.success('Print Successful', payload && payload.job ? payload.job : undefined, { sound: 'PRINTER_SUCCESS', data: payload });
    });

    // ── Sync / connectivity events ───────────────────────────────────────────
    bus.on(EV.SYNC_SUCCESS || 'SYNC_SUCCESS', function (payload) {
      notify.success('Synced', undefined, { sound: false, duration: 2000, data: payload });
    });

    bus.on(EV.SYNC_FAILURE || 'SYNC_FAILURE', function (payload) {
      notify.error('Sync Failed', payload && payload.reason ? payload.reason : 'Check your connection.', { sound: 'SYNC_FAILURE', data: payload });
    });

    bus.on(EV.SYNC_OFFLINE || 'SYNC_OFFLINE', function (payload) {
      notify.warning('Working Offline', 'Changes will sync when connection returns.', { sound: 'SYNC_OFFLINE', data: payload });
    });

    // ── Config / session events ──────────────────────────────────────────────
    bus.on(EV.CONFIG_UPDATED || 'CONFIG_UPDATED', function (payload) {
      notify.info('Settings Updated', 'Configuration synced from server.', { sound: false, data: payload });
    });

    bus.on(EV.SESSION_EXPIRED || 'SESSION_EXPIRED', function (payload) {
      notify.error('Session Expired', 'Please log in again.', { sound: 'error', duration: 0, data: payload });
    });

    // ── Kitchen Display events ───────────────────────────────────────────────
    bus.on(EV.KDS_NEW_ORDER || 'KDS_NEW_ORDER', function (payload) {
      var id = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.info('New KDS Order' + id, undefined, { sound: 'KDS_NEW_ORDER', duration: 3000, data: payload });
    });

    bus.on(EV.KDS_ORDER_LATE || 'KDS_ORDER_LATE', function (payload) {
      var id   = (payload && payload.orderId) ? ' #' + String(payload.orderId).slice(-4) : '';
      var mins = (payload && payload.minutes) ? payload.minutes + ' min late' : undefined;
      notify.warning('Order Overdue' + id, mins, { sound: 'KDS_ORDER_LATE', duration: 6000, data: payload });
    });

    // ── Phase 7E.5.3: Kitchen Action Push Notifications ────────────────────
    // These events are emitted by kitchen.js when the chef transitions orders.
    // notify.js is the global handler; page-specific UI (badges, card flash) is
    // handled by table.js and counter.js which listen independently.
    //
    // Dedup guard: tracks last-notified key per event type so rapid re-emits
    // (e.g. BroadcastChannel echo arriving while same-tab handler fires) don't
    // stack duplicate toasts. Key = event + orderId; TTL = 3 s.
    var _kNotifSeen = {};
    function _kNotifGuard(evt, orderId) {
      var key = evt + ':' + (orderId || 'x');
      var now = Date.now();
      if (_kNotifSeen[key] && now - _kNotifSeen[key] < 3000) return true; // duplicate
      _kNotifSeen[key] = now;
      return false;
    }

    bus.on('KITCHEN_PREPARING', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_PREPARING', payload.orderId)) return;
      // This is an operational event for kitchen/counter staff — contextual only.
      // Notify listeners on counter (kitchen source only, don't re-show on kitchen itself)
      var tbl  = payload.tableId ? 'Table ' + payload.tableId : (payload.source || '');
      var id   = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.info(
        '🍳 Preparing' + id,
        tbl ? tbl + ' — cooking started' : 'Cooking started',
        { sound: 'info', duration: 3500, data: payload }
      );
    });

    bus.on('KITCHEN_READY', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_READY', payload.orderId)) return;
      var tbl = payload.tableId ? 'Table ' + payload.tableId : '';
      var id  = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      notify.success(
        '✅ Ready' + (tbl ? ' — ' + tbl : '') + id,
        tbl ? tbl + ' order ready for service' : 'Order ready for service',
        { sound: 'ORDER_PREPARED', duration: 5000, data: payload }
      );
    });

    bus.on('KITCHEN_DELAY_ALERT', function (payload) {
      if (!payload) return;
      if (_kNotifGuard('KITCHEN_DELAY_ALERT', payload.orderId)) return;
      var tbl  = payload.tableId ? 'Table ' + payload.tableId : '';
      var id   = payload.orderId ? ' #' + String(payload.orderId).slice(-4) : '';
      var mins = payload.minutes ? payload.minutes + ' min overdue' : 'Delayed';
      notify.warning(
        '⏱ Delay Alert' + id,
        (tbl ? tbl + ' — ' : '') + mins,
        { sound: 'KDS_ORDER_LATE', duration: 7000, data: payload }
      );
    });
    // ── End Phase 7E.5.3 ───────────────────────────────────────────────────

    console.log('[Notify] ✅ Event bus wiring complete — all TF_EVENTS mapped.');
  }

  // Wire immediately if eventBus is already on window.
  // Also hooks into DOMContentLoaded in case scripts load out of order.
  if (typeof global.eventBus !== 'undefined') {
    _wireEventBus();
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      if (typeof global.eventBus !== 'undefined') {
        _wireEventBus();
      } else {
        console.warn('[Notify] eventbus.js still not found after DOMContentLoaded. Load eventbus.js before notify.js.');
      }
    });
  }

  // ─── Expose on window ─────────────────────────────────────────────────────
  global.TFToast = TFToast;
  global.TFSound = TFSound;
  global.TFLog   = TFLog;
  global.notify  = notify;

  console.log('[Notify] ✅ Notification manager ready (TFToast, TFSound, TFLog, notify).');

}(window));