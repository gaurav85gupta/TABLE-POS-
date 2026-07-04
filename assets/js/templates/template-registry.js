// ═══════════════════════════════════════════════════════════════════════════
//  frontend/assets/js/printing/templates/template-registry.js
//  TableFlow Native POS Printing — Phase 19: Template Engine
//
//  PURPOSE
//  ─────────────────────────────────────────────────────────────────────────
//  Single Source Of Truth for all receipt templates.
//  Manages registration, lookup, default resolution, and listing.
//
//  RESPONSIBILITIES
//  ─────────────────────────────────────────────────────────────────────────
//  ✅ Register templates (from individual template files)
//  ✅ Lookup by templateId → TemplateRegistry.get(id)
//  ✅ Return the system default → TemplateRegistry.getDefault()
//  ✅ List all registered templates → TemplateRegistry.list()
//  ✅ Fallback to 'classic' when requested id not found
//  ✅ Never crash — all paths have safe fallbacks
//
//  TEMPLATE CONTRACT
//  ─────────────────────────────────────────────────────────────────────────
//  Each registered template object MUST have:
//    id:          string           — unique identifier
//    name:        string           — human label (for Settings UI)
//    description: string           — short explanation
//    render:      function(billData, widthProfile) → string
//
//  LOAD ORDER
//  ─────────────────────────────────────────────────────────────────────────
//  Load this file BEFORE individual template files:
//    1. template-registry.js   ← this file
//    2. classic-template.js    ← self-registers on load
//    3. compact-template.js    ← self-registers on load
//    4. modern-template.js     ← self-registers on load
//    5. hotel-template.js      ← self-registers on load
//    6. template-renderer.js   ← consumes this registry
//
//  DOES NOT TOUCH
//  ─────────────────────────────────────────────────────────────────────────
//  ✘ print-helpers.js / generateThermalBill() — untouched
//  ✘ PrinterEngine / PrintService — untouched
//  ✘ WidthProfiles / PrinterConfig — untouched
//  ✘ BillingConfigManager — untouched
//  ✘ Any localStorage keys
// ═══════════════════════════════════════════════════════════════════════════

(function (global) {
  'use strict';

  // ── Guard ─────────────────────────────────────────────────────────────────
  if (global.TemplateRegistry && global.TemplateRegistry._phase === '19') {
    console.log('[TemplateRegistry] Already loaded (Phase 19) — skipping re-init.');
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL STATE
  // ══════════════════════════════════════════════════════════════════════════

  // Map of templateId → template object
  var _registry = {};

  // Default template id — used when no templateId specified or lookup fails
  var DEFAULT_TEMPLATE_ID = 'classic';

  // ══════════════════════════════════════════════════════════════════════════
  //  INTERNAL VALIDATION
  // ══════════════════════════════════════════════════════════════════════════

  function _validate(template) {
    if (!template || typeof template !== 'object') {
      return 'Template must be an object.';
    }
    if (!template.id || typeof template.id !== 'string') {
      return 'Template must have a string id.';
    }
    if (!template.name || typeof template.name !== 'string') {
      return 'Template must have a string name.';
    }
    if (!template.description || typeof template.description !== 'string') {
      return 'Template must have a string description.';
    }
    if (typeof template.render !== 'function') {
      return 'Template must have a render(billData, widthProfile) function.';
    }
    return null; // valid
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PUBLIC API
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * register(template)
   *
   * Registers a template in the registry.
   * Called automatically by each template file on load (self-registration).
   * Can also be called manually for custom/3rd-party templates.
   *
   * @param {object} template — must satisfy template contract (see above)
   * @returns {boolean} true if registered successfully, false otherwise
   */
  function register(template) {
    var err = _validate(template);
    if (err) {
      console.error('[TemplateRegistry] register() — invalid template:', err, template);
      return false;
    }

    var isUpdate = !!_registry[template.id];
    _registry[template.id] = template;

    console.log(
      '[TemplateRegistry] ' + (isUpdate ? 'Updated' : 'Registered') + ':',
      template.id, '—', template.name
    );

    return true;
  }

  /**
   * get(templateId)
   *
   * Returns the template object for the given id.
   * Falls back to the 'classic' template if id not found.
   * Falls back to the first registered template if 'classic' not registered.
   * Never returns null (as long as at least one template is registered).
   *
   * @param {string} [templateId]  — template id to look up
   * @returns {object|null}        — template object or null if registry empty
   */
  function get(templateId) {
    // Exact match
    if (templateId && _registry[templateId]) {
      return _registry[templateId];
    }

    // Log a warning if a specific id was requested but not found
    if (templateId && templateId !== DEFAULT_TEMPLATE_ID) {
      console.warn(
        '[TemplateRegistry] get() — template not found:', templateId,
        '— falling back to', DEFAULT_TEMPLATE_ID
      );
    }

    // Fallback: classic
    if (_registry[DEFAULT_TEMPLATE_ID]) {
      return _registry[DEFAULT_TEMPLATE_ID];
    }

    // Last resort: first registered template
    var keys = Object.keys(_registry);
    if (keys.length > 0) {
      console.warn('[TemplateRegistry] get() — classic not registered; using first available:', keys[0]);
      return _registry[keys[0]];
    }

    // Empty registry
    console.error('[TemplateRegistry] get() — registry is empty. No templates loaded.');
    return null;
  }

  /**
   * getDefault()
   *
   * Returns the system default template (classic).
   * Equivalent to get(DEFAULT_TEMPLATE_ID).
   *
   * @returns {object|null}
   */
  function getDefault() {
    return get(DEFAULT_TEMPLATE_ID);
  }

  /**
   * list()
   *
   * Returns metadata for all registered templates.
   * Safe to expose to settings UI — does not include render functions.
   *
   * @returns {Array<{ id, name, description, phase, thermalFriendly }>}
   */
  function list() {
    return Object.keys(_registry).map(function (id) {
      var t = _registry[id];
      return {
        id:              t.id,
        name:            t.name,
        description:     t.description,
        phase:           t.phase           || '19',
        thermalFriendly: t.thermalFriendly !== false,
        supportsLogo:    !!t.supportsLogo,
        minCharWidth:    t.minCharWidth    || 28,
        maxCharWidth:    t.maxCharWidth    || 80,
      };
    });
  }

  /**
   * has(templateId)
   *
   * Returns true if a template with the given id is registered.
   *
   * @param {string} templateId
   * @returns {boolean}
   */
  function has(templateId) {
    return !!(templateId && _registry[templateId]);
  }

  /**
   * unregister(templateId)
   *
   * Removes a template from the registry.
   * Primarily for testing. Cannot unregister 'classic'.
   *
   * @param {string} templateId
   * @returns {boolean} true if removed, false if not found or protected
   */
  function unregister(templateId) {
    if (templateId === DEFAULT_TEMPLATE_ID) {
      console.warn('[TemplateRegistry] unregister() — cannot unregister the default template (classic).');
      return false;
    }
    if (!_registry[templateId]) return false;
    delete _registry[templateId];
    console.log('[TemplateRegistry] Unregistered:', templateId);
    return true;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DIAGNOSTICS
  // ══════════════════════════════════════════════════════════════════════════

  function status() {
    return {
      phase:            '19',
      module:           'template-registry',
      registeredCount:  Object.keys(_registry).length,
      defaultTemplate:  DEFAULT_TEMPLATE_ID,
      registeredIds:    Object.keys(_registry),
      templates:        list(),
    };
  }

  // ── Expose globally ───────────────────────────────────────────────────────
  global.TemplateRegistry = {
    _phase:  '19',
    _module: 'template-registry',

    register,
    get,
    getDefault,
    list,
    has,
    unregister,
    status,
  };

  console.log('[TemplateRegistry] ✅ Phase 19 loaded — registry active, awaiting template registrations.');

}(window));
