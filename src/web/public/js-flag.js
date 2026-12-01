/* global document */
// Loaded synchronously in <head> (not deferred) so <html class="js"> is set before the first paint.
// Every `html.js` / `html:not(.js)` rule in pulse.css depends on it; setting it later (in the deferred
// pulse.js) let the no-JS fallbacks (e.g. the filter Apply button) flash on load. External file: CSP
// forbids inline scripts.
document.documentElement.classList.add('js');
