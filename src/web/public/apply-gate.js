// Debounced "apply while typing" for text filters, as a pure state machine (no DOM): pulse.js wires
// it to an input, and src/web/apply-gate.test.ts evaluates this file and tests it with fake timers.
//   - input(value, composing): (re)start the debounce; ignored while an IME is composing
//   - compositionEnd(): restart the debounce
//   - enter() / clear() / blur(): apply now
// A value is sent only if it differs from the last one sent (no duplicates, no no-op requests).
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- a page global, used by pulse.js
var PulseApplyGate = function (opts) {
  var lastSent = opts.initial;
  var timer = null;
  var current = opts.initial;
  var flush = function () {
    if (timer !== null) opts.clearTimer(timer);
    timer = null;
    if (current === lastSent) return false;
    lastSent = current;
    opts.send(current);
    return true;
  };
  var schedule = function () {
    if (!opts.wait) return;
    if (timer !== null) opts.clearTimer(timer);
    timer = opts.setTimer(flush, opts.wait);
  };
  return {
    input: function (value, composing) {
      current = value;
      if (!composing) schedule();
    },
    compositionEnd: function (value) {
      current = value;
      schedule();
    },
    enter: function (value) {
      current = value;
      return flush();
    },
    lastSent: function () {
      return lastSent;
    },
  };
};
