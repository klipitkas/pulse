/* global document, window, EventSource, requestAnimationFrame */
// Pulse client glue: the only first-party script. Everything else is htmx + server HTML.
// No inline styles (CSP): state is expressed with classes, attributes and `hidden`.
(function () {
  'use strict';

  // <html class="js"> is set by js-flag.js, synchronously in <head>.

  function fire(el, name) {
    if (window.htmx) window.htmx.trigger(el, name);
  }

  // ------------------------------------------------------------------ component registry
  // Behaviour is keyed by data-component="<name>" on server-rendered markup. init(el) runs once
  // per element (tracked in a WeakSet), on load and for nodes htmx swaps in (htmx:load).
  var registry = {};
  var initialised = new WeakSet();
  function register(name, init) {
    registry[name] = init;
  }
  function initComponents(root) {
    if (!root || !root.querySelectorAll) return;
    var els = Array.prototype.slice.call(root.querySelectorAll('[data-component]'));
    if (root.hasAttribute && root.hasAttribute('data-component')) els.unshift(root);
    els.forEach(function (el) {
      var init = registry[el.getAttribute('data-component')];
      if (!init || initialised.has(el)) return;
      initialised.add(el);
      try {
        init(el);
      } catch (err) {
        // One broken component must not take the others (or the page) down with it.
        console.error('[pulse]', el.getAttribute('data-component'), err);
      }
    });
  }

  // ------------------------------------------------------------------ live (SSE), data-component="live"
  // The server pushes `event: change` on /apps/:id/events when the app's data changes. We fire
  // `pulse:change` on every [data-live] element; their hx-trigger ("pulse:change throttle:1s")
  // re-fetches the fragment. We own the EventSource (rather than htmx's SSE extension) because we
  // close it while the tab is hidden, reopen it on return, and fall back to polling, none of which
  // that extension exposes.
  register('live', function (conn) {
    if (!('EventSource' in window)) {
      conn.setAttribute('data-state', 'off');
      conn.querySelector('.conn-text').textContent = 'Not live';
      return;
    }
    var url = conn.getAttribute('data-events');
    var pollMs = Number(conn.getAttribute('data-poll-s') || 5) * 1000;
    var es = null;
    var pollTimer = null;
    var openTimer = null;
    var failures = 0;
    var everOpened = false;
    var polling = false;

    var signedOut = false;

    var LABELS = { live: 'Live', connecting: 'Live', paused: 'Paused', reconnecting: 'Reconnecting', polling: 'Polling', off: 'Not live', signedout: 'Signed out' };
    var setState = function (s) {
      conn.setAttribute('data-state', s);
      var t = conn.querySelector('.conn-text');
      if (t) t.textContent = conn.getAttribute('data-list') === 'paused' && s === 'live' ? 'Paused' : LABELS[s];
      conn.title =
        s === 'live' ? 'Updates are pushed as workflows change'
        : s === 'paused' ? 'Updates pause while this tab is hidden'
        : s === 'polling' ? 'Live push is unavailable (a proxy may be buffering it); refreshing every ' + pollMs / 1000 + 's'
        : s === 'signedout' ? 'Your session has ended; reload the page to sign in again'
        : 'Connection lost; retrying';
    };
    // Hold a live refresh while the user is pointing at or working inside a region marked [data-hold]
    // (the list table, the steps card): new rows would shift what's under the cursor, so a click on
    // "copy" or a row would land on the wrong workflow. The held refresh is applied as soon as the
    // pointer leaves / focus moves out. Other live regions (counts) keep updating; the list's #live
    // badge shows the held state.
    var held = new Set();
    var regionOf = function (el) {
      var sel = el.getAttribute('hx-target');
      return sel ? document.querySelector(sel) : el;
    };
    var busy = function (region) {
      if (!region) return false;
      if (document.querySelector('dialog[open]')) return true;
      // Touch: no :hover, so hold while the user is touching/scrolling and for 1.5s after.
      if (Date.now() - lastTouch < 1500) return true;
      // Focus inside the filter bar (or any [data-hold-focus]) also holds the list: a swap would move
      // the results under the user while they're choosing filters.
      var a = document.activeElement;
      var focused = a && a !== document.body ? a : null;
      if (focused) {
        var holders = document.querySelectorAll('[data-hold-focus]');
        for (var h = 0; h < holders.length; h++) if (holders[h].contains(focused)) return true;
      }
      var zones = Array.prototype.slice.call(region.querySelectorAll('[data-hold]'));
      if (region.hasAttribute('data-hold')) zones.push(region);
      return zones.some(function (z) {
        return z.matches(':hover') || (focused !== null && z.contains(focused));
      });
    };
    var heldChanges = 0;
    var setHeld = function (el, on) {
      if (on) held.add(el);
      else held.delete(el);
      var badge = document.getElementById('live');
      if (!badge || el !== badge) return;
      // "Held · N new": how many change notifications arrived while the list was held.
      heldChanges = on ? heldChanges + 1 : 0;
      var ht = badge.querySelector('.held-text');
      if (ht) ht.textContent = on ? 'Held · ' + heldChanges + ' new' : 'Held';
      badge.classList.toggle('is-held', on);
      badge.title = on ? 'New workflows will appear when the pointer leaves the list' : 'New workflows appear at the top as they are recorded';
    };
    var refreshAll = function () {
      document.querySelectorAll('[data-live]').forEach(function (el) {
        if (busy(regionOf(el))) {
          setHeld(el, true);
          return;
        }
        fire(el, 'pulse:change');
      });
    };
    var releaseHeld = function () {
      if (!held.size) return;
      // Defer one tick so :hover / activeElement reflect where the pointer/focus went.
      setTimeout(function () {
        held.forEach(function (el) {
          if (!document.contains(el)) return held.delete(el);
          if (busy(regionOf(el))) return;
          setHeld(el, false);
          fire(el, 'pulse:change');
        });
      }, 0);
    };
    var lastTouch = 0;
    var touchTimer = null;
    var onTouch = function () {
      lastTouch = Date.now();
      clearTimeout(touchTimer);
      touchTimer = setTimeout(releaseHeld, 1600);
    };
    ['touchstart', 'touchmove', 'scroll'].forEach(function (t) {
      document.addEventListener(
        t,
        function () {
          if (t === 'scroll' && !window.matchMedia('(pointer: coarse)').matches) return;
          onTouch();
        },
        { passive: true },
      );
    });
    // Anything that can end a hold: the pointer leaving, focus moving, a dialog closing.
    ['pointerout', 'focusout', 'pulse:modal-closed'].forEach(function (t) {
      document.addEventListener(t, releaseHeld);
    });
    // Paged list: the table no longer follows (its badge says so), so the top bar says Paused too.
    var listPaused = false;
    var syncListPaused = function () {
      var paused = !!document.querySelector('#live.is-paused');
      if (paused === listPaused) return;
      listPaused = paused;
      var t = conn.querySelector('.conn-text');
      if (paused) {
        conn.setAttribute('data-list', 'paused');
        if (t) t.textContent = 'Paused';
        conn.title = 'Older pages are loaded, so the list is not following new workflows';
      } else {
        conn.removeAttribute('data-list');
        setState(conn.getAttribute('data-state') || 'live');
      }
    };
    document.addEventListener('htmx:afterSettle', syncListPaused);
    syncListPaused();
    var stopSource = function () {
      if (es) es.close();
      es = null;
      clearTimeout(openTimer);
    };
    var startPolling = function () {
      stopSource();
      polling = true;
      setState('polling');
      clearInterval(pollTimer);
      pollTimer = setInterval(refreshAll, pollMs);
    };
    var connect = function (refreshOnOpen) {
      stopSource();
      es = new EventSource(url);
      // A buffering proxy can hold the stream open without ever delivering the first event.
      openTimer = setTimeout(startPolling, 10000);
      es.addEventListener('ready', function () {
        clearTimeout(openTimer);
        failures = 0;
        everOpened = true;
        setState('live');
        if (refreshOnOpen) refreshAll();
        refreshOnOpen = true; // any later reopen (after an error) also catches up once
      });
      es.addEventListener('change', refreshAll);
      es.onerror = function () {
        // A non-200 answer closes the EventSource for good. 401 means the session ended (auth):
        // stop for good and say so, rather than retrying or polling.
        if (es && es.readyState === EventSource.CLOSED && window.fetch) {
          var ctrl = window.AbortController ? new window.AbortController() : null;
          window
            .fetch(url, { headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', signal: ctrl ? ctrl.signal : undefined })
            .then(function (r) {
              if (ctrl) ctrl.abort();
              if (r.status !== 401) return;
              signedOut = true;
              stopSource();
              clearInterval(pollTimer);
              setState('signedout');
            })
            .catch(function () {});
        }
        failures++;
        // EventSource retries on its own (server sends retry: 3000). Give up after repeated
        // failures with no success at all, e.g. SSE blocked or the connection cap reached.
        if (!everOpened && failures >= 3) startPolling();
        else setState('reconnecting');
      };
    };

    document.addEventListener('visibilitychange', function () {
      if (signedOut) return;
      if (document.hidden) {
        stopSource();
        clearInterval(pollTimer);
        setState('paused');
      } else if (polling) {
        startPolling();
        refreshAll();
      } else {
        connect(true);
      }
    });
    if (!document.hidden) connect(false);
    else setState('paused');
  });

  // Timed polling (the error panel's retry) skips requests while the tab is hidden. htmx trigger
  // filters ("[document.visibilityState === 'visible']") need eval, which allowEval:false and the
  // CSP both forbid; htmx then treats the filter as true. Cancelling here works because htmx
  // aborts a request when htmx:beforeRequest is default-prevented, and keeps its timer going.
  document.addEventListener('htmx:beforeRequest', function (e) {
    var elt = e.detail && e.detail.elt;
    if (document.hidden && elt && elt.hasAttribute('data-poll')) e.preventDefault();
  });

  // ------------------------------------------------------------------ multiselect
  // Markup (server-rendered, works as a plain <details> + checkboxes without JS):
  // details[data-component=multiselect] > summary.ms-trigger + .menu > (.ms-q search, .ms-count, .ms-clear,
  // .ms-list[role=listbox] > label.ms-row[role=option] > input[type=checkbox], .ms-empty, .ms-add)
  // Popovers built on <details>: only one open at a time; outside click closes.
  var POPOVER = 'details[data-component="multiselect"], details[data-component="acct-menu"]';
  function openPopovers() {
    return Array.prototype.slice.call(document.querySelectorAll(POPOVER)).filter(function (d) {
      return d.open;
    });
  }
  // Sidebar account menu (theme + Sign out): a <details> popover sharing the outside-click rule above.
  // Esc closes it and returns focus to the ⋯ button; opening it closes any open dropdown.
  register('acct-menu', function (d) {
    var summary = d.querySelector('summary');
    d.addEventListener('toggle', function () {
      if (!d.open) return;
      openPopovers().forEach(function (o) {
        if (o !== d) o.open = false;
      });
    });
    d.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !d.open) return;
      e.preventDefault();
      d.open = false;
      if (summary) summary.focus();
    });
  });

  register('multiselect', function (ms) {
    var summary = ms.querySelector('summary');
    var q = ms.querySelector('.ms-q');
    var qClear = ms.querySelector('.menu-search .clear-x');
    var list = ms.querySelector('.ms-list');
    var count = ms.querySelector('.ms-count');
    var clearBtn = ms.querySelector('.ms-clear');
    var empty = ms.querySelector('.ms-empty');
    var add = ms.querySelector('.ms-add');
    var addValue = add && add.querySelector('.ms-add-value');
    var valueEl = summary.querySelector('.ms-value');
    var noun = ms.getAttribute('data-noun') || 'items';
    var free = ms.hasAttribute('data-free');
    var single = ms.hasAttribute('data-single');
    // The no-JS <select> lives in a <noscript>; content htmx swaps in is parsed with scripting off, so
    // there it becomes a real field that would be submitted next to the radios (stale value). Drop it.
    if (single && ms.parentNode) {
      Array.prototype.forEach.call(ms.parentNode.querySelectorAll(':scope > noscript'), function (n) {
        n.remove();
      });
    }
    var emptyDefault = empty ? empty.textContent : '';
    var active = -1;
    var navigated = false; // Space toggles only after arrow navigation; otherwise it types a space

    var rows = function () {
      return Array.prototype.slice.call(list.querySelectorAll('.ms-row'));
    };
    var visible = function () {
      return rows().filter(function (r) {
        return !r.hidden;
      });
    };
    var box = function (r) {
      return r.querySelector('input[type=checkbox], input[type=radio]');
    };

    var syncSummary = function () {
      var on = rows().filter(function (r) {
        return box(r).checked;
      });
      // One value: the value (with its status dot); several: the first value plus a "+N" chip in a fixed slot.
      var textEl = valueEl.querySelector('.ms-value-text') || valueEl;
      textEl.textContent = on.length === 0 ? (single ? 'Choose…' : 'Any') : on[0].getAttribute('data-display') || on[0].getAttribute('data-label');
      var dot = valueEl.querySelector('.dot');
      var rowDot = on[0] && on[0].querySelector('.dot');
      if (dot && !rowDot) dot.remove();
      else if (rowDot) {
        var copy = rowDot.cloneNode(true);
        if (dot) dot.replaceWith(copy);
        else valueEl.insertBefore(copy, textEl);
      }
      var moreEl = summary.querySelector('.ms-more');
      if (moreEl) {
        moreEl.hidden = on.length < 2;
        moreEl.textContent = '+' + Math.max(on.length - 1, 0);
      }
      valueEl.classList.toggle('mono', on.length >= 1 && ms.classList.contains('ms-mono'));
      summary.classList.toggle('has-value', on.length > 0);
      if (clearBtn) clearBtn.disabled = on.length === 0;
      rows().forEach(function (r) {
        r.setAttribute('aria-selected', box(r).checked ? 'true' : 'false');
      });
    };

    var setActive = function (i) {
      var vis = visible();
      rows().forEach(function (r) {
        r.classList.remove('is-active');
      });
      if (!vis.length) {
        active = -1;
        q.removeAttribute('aria-activedescendant');
        return;
      }
      active = Math.max(0, Math.min(i, vis.length - 1));
      var r = vis[active];
      r.classList.add('is-active');
      q.setAttribute('aria-activedescendant', r.id);
      r.scrollIntoView({ block: 'nearest' });
    };

    var highlight = function (r, needle) {
      var text = r.querySelector('.ms-text');
      var label = r.getAttribute('data-label');
      var i = needle ? label.toLowerCase().indexOf(needle) : -1;
      if (i < 0) {
        if (text.childElementCount) text.textContent = label;
        return;
      }
      var mark = document.createElement('mark');
      mark.textContent = label.slice(i, i + needle.length);
      text.replaceChildren(document.createTextNode(label.slice(0, i)), mark, document.createTextNode(label.slice(i + needle.length)));
    };

    var filter = function () {
      var raw = q.value.trim();
      var needle = raw.toLowerCase();
      var shown = 0;
      var matched = 0;
      var exact = false;
      rows().forEach(function (r) {
        var label = (r.getAttribute('data-search') || r.getAttribute('data-label')).toLowerCase();
        var hit = !needle || label.indexOf(needle) >= 0;
        if (needle && (label === needle || box(r).value.toLowerCase() === needle)) exact = true;
        // Applied values stay visible (pinned at the top by the server) even when they don't match.
        var show = hit || (!single && box(r).checked);
        r.hidden = !show;
        r.classList.toggle('is-pinned', show && !hit);
        if (show) shown++;
        if (hit && needle) matched++;
        highlight(r, hit ? needle : '');
      });
      var total = rows().length;
      var pinned = rows().filter(function (r) {
        return r.classList.contains('is-pinned');
      }).length;
      var one = function (n, word) {
        return n + ' ' + (n === 1 ? (/(uses|xes)$/.test(word) ? word.slice(0, -2) : word.replace(/s$/, '')) : word);
      };
      count.textContent = needle ? (matched === 1 ? '1 match' : matched + ' matches') + (pinned ? ' · ' + pinned + ' selected' : '') : one(total, noun);
      if (empty) {
        empty.hidden = needle ? matched > 0 : total > 0;
        empty.textContent = needle ? 'No matches for “' + raw + '”' : emptyDefault;
      }
      if (add) {
        add.hidden = !(free && raw && !exact);
        addValue.textContent = raw;
      }
      if (qClear) qClear.hidden = !q.value;
      list.scrollTop = 0;
      setActive(shown ? firstMatchIndex() : -1);
    };
    var firstMatchIndex = function () {
      var vis = visible();
      if (single && !q.value.trim()) {
        for (var k = 0; k < vis.length; k++) if (box(vis[k]).checked) return k;
      }
      for (var i = 0; i < vis.length; i++) if (!vis[i].classList.contains('is-pinned')) return i;
      return 0;
    };

    var commit = function (input) {
      // One change event bubbling to the form = one htmx request.
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    var toggle = function (r) {
      var b = box(r);
      if (single) {
        // Single choice: pick it, tell the form (htmx re-plans etc.), close, back to the trigger.
        if (!b.checked) {
          b.checked = true;
          syncSummary();
          commit(b);
        }
        close(true);
        return;
      }
      b.checked = !b.checked;
      syncSummary();
      commit(b);
    };

    var open = function () {
      if (!ms.open) ms.open = true;
    };
    var close = function (focusTrigger) {
      if (!ms.open) return;
      ms.classList.add('is-closing');
      setTimeout(function () {
        ms.classList.remove('is-closing');
        ms.open = false;
      }, 120);
      if (focusTrigger) summary.focus();
    };

    // Inside a dialog the body scrolls (overflow: auto) and would clip the menu: there it opens in
    // the top layer (Popover API), fixed under the trigger (or above it when there's no room below),
    // as wide as the trigger, and follows it on scroll/resize. Placement is set through CSSOM custom
    // properties (allowed by the CSP, unlike style attributes). It stays a DOM child of the
    // <details>, so outside-click, keyboard and search work unchanged.
    var menu = ms.querySelector('.menu');
    var floating = !!(menu && ms.closest('dialog') && typeof menu.showPopover === 'function');
    var place = function () {
      var r = summary.getBoundingClientRect();
      var vh = window.innerHeight;
      var below = vh - r.bottom - 12;
      var above = r.top - 12;
      var up = menu.scrollHeight > below && above > below;
      menu.classList.toggle('is-up', up);
      menu.style.setProperty('--pop-x', Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 260) - 8)) + 'px');
      menu.style.setProperty('--pop-w', r.width + 'px');
      menu.style.setProperty('--pop-top', r.bottom + 6 + 'px');
      menu.style.setProperty('--pop-bottom', vh - r.top + 6 + 'px');
      menu.style.setProperty('--pop-max-h', Math.max(160, (up ? above : below) - 6) + 'px');
    };
    var follow = function (on) {
      var m = on ? 'addEventListener' : 'removeEventListener';
      window[m]('scroll', place, true);
      window[m]('resize', place);
      if (q) q[m]('input', place);
    };
    if (floating) menu.setAttribute('popover', 'manual');

    ms.addEventListener('toggle', function () {
      summary.setAttribute('aria-expanded', ms.open ? 'true' : 'false');
      if (floating) {
        if (ms.open) {
          place();
          if (!menu.matches(':popover-open')) menu.showPopover();
          place();
          follow(true);
        } else {
          follow(false);
          if (menu.matches(':popover-open')) menu.hidePopover();
        }
      }
      if (!ms.open) return;
      openPopovers().forEach(function (d) {
        if (d !== ms) d.open = false;
      });
      // Re-pin: move checked rows to the top so applied values are seen first (multi only:
      // single-choice lists keep their natural order, e.g. steps).
      (single ? [] : rows())
        .filter(function (r) {
          return box(r).checked;
        })
        .reverse()
        .forEach(function (r) {
          list.prepend(r);
        });
      q.value = '';
      navigated = false;
      filter();
      q.focus();
    });
    summary.setAttribute('aria-expanded', 'false');
    // Esc anywhere inside the popover (e.g. after clicking a row) closes it.
    ms.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && e.target !== q) {
        e.preventDefault();
        close(true);
      }
    });

    summary.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        open();
      }
    });

    // The search box is not a form field, but its change/input events would bubble to the form.
    ['change', 'input'].forEach(function (t) {
      q.addEventListener(t, function (e) {
        e.stopPropagation();
        if (t === 'input') {
          navigated = false;
          filter();
        }
      });
    });
    q.addEventListener('keydown', function (e) {
      var vis = visible();
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        navigated = true;
        setActive(active + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        navigated = true;
        setActive(active - 1);
      } else if (e.key === 'Home' && navigated) {
        e.preventDefault();
        setActive(0);
      } else if (e.key === 'End' && navigated) {
        e.preventDefault();
        setActive(vis.length - 1);
      } else if (e.key === 'Enter' || (e.key === ' ' && navigated)) {
        e.preventDefault(); // never submit the form from the search box
        if (active >= 0 && vis[active]) toggle(vis[active]);
        else if (e.key === 'Enter' && add && !add.hidden) add.click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (q.value) {
          q.value = '';
          filter();
        } else close(true);
      } else if (e.key === 'Tab') {
        close(false);
      }
    });

    list.addEventListener('click', function (e) {
      // Clicking the label toggles the checkbox natively; keep summary and aria in sync.
      if (e.target.matches && e.target.matches('input[type=checkbox], input[type=radio]')) {
        syncSummary();
        if (single) close(true);
      }
    });
    list.addEventListener('mousemove', function (e) {
      var r = e.target.closest && e.target.closest('.ms-row');
      if (!r) return;
      var i = visible().indexOf(r);
      if (i !== active) {
        navigated = true;
        setActive(i);
      }
    });

    if (clearBtn) clearBtn.addEventListener('click', function () {
      var last = null;
      rows().forEach(function (r) {
        if (box(r).checked) {
          box(r).checked = false;
          last = box(r);
        }
      });
      syncSummary();
      filter();
      if (last) commit(last);
      q.focus();
    });

    if (qClear) {
      qClear.addEventListener('click', function () {
        q.value = '';
        filter();
        q.focus();
      });
    }

    if (add) {
      // Filter by a value that is not in the (bounded) list: add it as a checked row.
      add.addEventListener('click', function () {
        var v = q.value.trim();
        if (!v) return;
        var row = document.createElement('label');
        row.className = 'ms-row';
        row.setAttribute('role', 'option');
        row.id = list.id + '-x' + rows().length;
        row.setAttribute('data-label', v);
        var b = document.createElement('input');
        b.type = 'checkbox';
        b.name = ms.getAttribute('data-name');
        b.value = v;
        b.checked = true;
        b.tabIndex = -1;
        var t = document.createElement('span');
        t.className = 'ms-text' + (ms.classList.contains('ms-mono') ? ' mono' : '');
        t.textContent = v;
        row.append(b, t);
        list.prepend(row);
        q.value = '';
        syncSummary();
        filter();
        commit(b);
      });
    }

    syncSummary();
  });

  // ------------------------------------------------------------------ text-field: clear (×) button
  // Text filters apply while typing: a debounce (data-debounce, default 350ms) after the last
  // keystroke, Enter at once, the clear (×) at once. A value already sent is never sent twice, and
  // the form's hx-sync="this:replace" aborts older in-flight requests, so results are never stale.
  // Only #results is swapped, so the field keeps focus and caret. IME composition is respected.
  register('text-field', function (field) {
    var input = field.querySelector('input');
    var x = field.querySelector('.clear-x');
    if (!input) return;
    var composing = false;
    var gate = window.PulseApplyGate({
      initial: input.value,
      wait: Number(field.getAttribute('data-debounce') || 0),
      setTimer: function (fn, ms) {
        return setTimeout(fn, ms);
      },
      clearTimer: function (t) {
        clearTimeout(t);
      },
      send: function () {
        input.dispatchEvent(new Event('change', { bubbles: true })); // the form's htmx trigger
      },
    });
    input.addEventListener('compositionstart', function () {
      composing = true;
    });
    input.addEventListener('compositionend', function () {
      composing = false;
      gate.compositionEnd(input.value);
    });
    input.addEventListener('input', function (e) {
      if (x) x.hidden = !input.value;
      gate.input(input.value, composing || e.isComposing);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault(); // no native submit
        gate.enter(input.value);
      }
    });
    // The browser's own change (on blur) would submit again: route it through the gate instead.
    input.addEventListener('change', function (e) {
      if (!e.isTrusted) return;
      e.stopPropagation();
      gate.enter(input.value);
    });
    if (x) {
      x.addEventListener('click', function (e) {
        e.preventDefault();
        input.value = '';
        x.hidden = true;
        gate.enter('');
        input.focus();
      });
    }
  });

  // ------------------------------------------------------------------ dialog
  // A <dialog> swapped into the page opens as a modal (focus trap, Esc, inert background). Closing
  // removes it; focus returns to whatever opened it.
  var lastOpener = null;
  // Open: fade/slide in (CSS). Close (Esc, ×, Cancel, backdrop, after an action): play the close
  // animation first, then close() and (for swapped-in dialogs) remove. While a modal, the drawer or the
  // filter sheet is open the page behind doesn't scroll (html.scroll-lock + scrollbar-gutter: no
  // shift); live swaps are held while a dialog is open (busy()).
  var locks = 0;
  var lockScroll = function (on) {
    var root = document.documentElement;
    if (on) {
      if (locks++ === 0) {
        root.dataset.scrollY = String(window.scrollY);
        root.classList.add('scroll-lock');
      }
    } else if (--locks <= 0) {
      locks = 0;
      root.classList.remove('scroll-lock');
      var y = Number(root.dataset.scrollY || 0);
      if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
      document.dispatchEvent(new Event('pulse:modal-closed'));
    }
  };
  var reduceMotion = function () {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  };
  function openDialog(dlg, opener) {
    if (dlg.open) return;
    dlg.__opener = opener || null;
    dlg.classList.remove('is-closing');
    dlg.showModal();
    lockScroll(true);
  }
  function closeDialog(dlg) {
    if (!dlg.open || dlg.classList.contains('is-closing')) return;
    dlg.classList.add('is-closing');
    var done = false;
    var finish = function () {
      if (done) return;
      done = true;
      dlg.classList.remove('is-closing');
      dlg.close();
    };
    dlg.addEventListener('animationend', finish, { once: true });
    setTimeout(finish, reduceMotion() ? 0 : 220); // fallback if no animation runs
  }
  register('dialog', function (dlg) {
    var persistent = dlg.hasAttribute('data-persistent');
    if (!persistent && typeof dlg.showModal === 'function') openDialog(dlg, lastOpener);
    dlg.addEventListener('cancel', function (e) {
      e.preventDefault(); // Esc: animate instead of closing instantly
      closeDialog(dlg);
    });
    dlg.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('[data-close]')) closeDialog(dlg);
      else if (e.target === dlg) closeDialog(dlg); // backdrop click
    });
    dlg.addEventListener('close', function () {
      lockScroll(false);
      var opener = dlg.__opener;
      if (!persistent) dlg.remove();
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    });
  });
  // One delegated click listener for the page: an outside click closes open dropdowns; dialog openers
  // are remembered (focus returns there); page-level "Details" buttons open a dialog already in the page.
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target : null;
    var inside = t && t.closest(POPOVER);
    openPopovers().forEach(function (d) {
      if (d !== inside) d.open = false;
    });
    if (!t) return;
    var opener = t.closest('[hx-target="#dialog-root"]');
    if (opener) lastOpener = opener;
    var b = t.closest('[data-open-dialog]');
    var dlg = b && document.getElementById(b.getAttribute('data-open-dialog'));
    if (dlg && typeof dlg.showModal === 'function') {
      e.preventDefault();
      openDialog(dlg, b);
    }
  });
  // After a successful action the server asks to close the dialog (animated) instead of removing it.
  document.body.addEventListener('pulse-close-dialog', function () {
    document.querySelectorAll('dialog[open]').forEach(closeDialog);
  });

  // ------------------------------------------------------------------ toast
  // Announces a result, refreshes live regions once (an action changed the data), then fades out.
  register('toast', function (t) {
    document.body.dispatchEvent(new Event('pulse-refresh'));
    setTimeout(function () {
      t.classList.add('is-leaving');
      setTimeout(function () {
        t.remove();
      }, 240);
    }, 6000);
  });

  function cssEscape(s) {
    return window.CSS && typeof window.CSS.escape === 'function' ? window.CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  // ------------------------------------------------------------------ json-tools, step-jump
  // Expand / collapse every node of the payload's JSON tree.
  register('json-tools', function (tools) {
    var df = tools.getAttribute('data-for') || '';
    var payload = df ? document.querySelector('[data-payload="' + cssEscape(df) + '"]') : null;
    tools.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-json]');
      if (!b || !payload) return;
      var open = b.getAttribute('data-json') === 'expand';
      payload.querySelectorAll('details.j-node').forEach(function (d) {
        d.open = open;
      });
      // Collapse keeps the top level open so the value never disappears entirely.
      if (!open) payload.querySelectorAll('.json > details.j-node').forEach(function (d) {
        d.open = true;
      });
    });
  });
  // ------------------------------------------------------------------ lazy
  // A <details data-component="lazy" data-lazy-target="#id"> whose body is fetched the first time it
  // opens: step bodies, a JSON node's "Show N more", the rest of a long text. The target carries
  // data-lazy-url and is marked data-loaded once filled; live swaps keep a filled target (hx-preserve)
  // or reopen the disclosure (data-keep-open), which loads it again. A failed load retries on the
  // next open.
  register('lazy', function (d) {
    var load = function () {
      if (!d.open || !window.htmx) return;
      var t = document.querySelector(d.getAttribute('data-lazy-target'));
      if (!t || t.hasAttribute('data-loaded') || t.hasAttribute('data-loading')) return;
      t.setAttribute('data-loading', '');
      t.setAttribute('aria-busy', 'true');
      window.htmx
        .ajax('GET', t.getAttribute('data-lazy-url'), { source: d, target: t, swap: 'innerHTML' })
        .then(function () {
          // An error response isn't swapped: the fallback is still there, so the next open retries.
          if (!t.querySelector(':scope > .lazy-fallback')) t.setAttribute('data-loaded', '');
        })
        .catch(function () {})
        .then(function () {
          t.removeAttribute('data-loading');
          t.removeAttribute('aria-busy');
        });
    };
    d.addEventListener('toggle', load);
    load();
  });
  // "Failed in step 3": open that step in the timeline, scroll to it, flash it.
  register('step-jump', function (a) {
    a.addEventListener('click', function (e) {
      var li = document.getElementById('step-' + a.getAttribute('data-step'));
      if (!li) return;
      e.preventDefault();
      var d = li.querySelector('details');
      if (d) d.open = true;
      li.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
      li.classList.remove('is-flash');
      void li.offsetWidth;
      li.classList.add('is-flash');
    });
  });

  // ------------------------------------------------------------------ theme
  // System / Light / Dark. Applies at once (data-theme, the light token sheet's media, color-scheme)
  // and persists in the pulse_theme cookie, which the server reads to render the next page right.
  register('theme', function (box) {
    var link = document.getElementById('theme-light');
    var meta = document.querySelector('meta[name="color-scheme"]');
    box.addEventListener('change', function (e) {
      var mode = e.target && e.target.value;
      if (!mode) return;
      var root = document.documentElement;
      // One frame without transitions, so the whole page switches at once instead of animating.
      root.classList.add('theme-switching');
      root.setAttribute('data-theme', mode);
      if (link) link.media = mode === 'light' ? 'all' : mode === 'dark' ? 'not all' : '(prefers-color-scheme: light)';
      if (meta) meta.setAttribute('content', mode === 'system' ? 'light dark' : mode);
      document.cookie = mode === 'system' ? 'pulse_theme=; Path=/; Max-Age=0; SameSite=Lax' : 'pulse_theme=' + mode + '; Path=/; Max-Age=31536000; SameSite=Lax';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          root.classList.remove('theme-switching');
        });
      });
    });
  });

  // ------------------------------------------------------------------ confirm-gate
  // A submit button with data-needs="<checkbox name>" stays disabled until that box is ticked.
  register('confirm-gate', function (form) {
    var btn = form.querySelector('[data-needs]');
    if (!btn) return;
    var box = form.querySelector('input[name="' + btn.getAttribute('data-needs') + '"]');
    if (!box) return;
    var sync = function () {
      btn.disabled = !box.checked;
    };
    box.addEventListener('change', function (e) {
      e.stopPropagation(); // not a re-plan trigger
      sync();
    });
    sync();
  });

  // One tab stop per table row (its link); `c` on a focused row copies its ID.
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'c' || e.metaKey || e.ctrlKey || e.altKey) return;
    var a = document.activeElement;
    if (!a || !a.classList || !a.classList.contains('row-link')) return;
    var btn = a.closest('tr') && a.closest('tr').querySelector('.copy-btn');
    if (btn) {
      e.preventDefault();
      btn.click();
    }
  });

  // ------------------------------------------------------------------ drawer, sheet (small screens)
  // A toggle (aria-controls) opens a panel that is part of the page on wide screens and an overlay on
  // small ones: the navigation drawer and the filter sheet. While open: scroll locked, focus trapped,
  // Esc / backdrop / [data-*-close] close it and focus returns to the toggle.
  function overlayPanel(toggle, openClass, host) {
    var panel = document.getElementById(toggle.getAttribute('aria-controls'));
    if (!panel) return;
    var backdrop = host.querySelector(':scope > .drawer-backdrop') || document.querySelector('.drawer-backdrop');
    var isOpen = function () {
      return host.classList.contains(openClass);
    };
    var focusables = function () {
      return Array.prototype.slice.call(panel.querySelectorAll('a[href], button:not([disabled]), input, summary, [tabindex]:not([tabindex="-1"])')).filter(function (el) {
        return el.offsetParent !== null;
      });
    };
    var close = function () {
      if (!isOpen()) return;
      host.classList.remove(openClass);
      lockScroll(false);
      toggle.setAttribute('aria-expanded', 'false');
      if (backdrop) backdrop.hidden = true;
      toggle.focus({ preventScroll: true });
    };
    var open = function () {
      host.classList.add(openClass);
      lockScroll(true);
      toggle.setAttribute('aria-expanded', 'true');
      if (backdrop && openClass === 'drawer-open') backdrop.hidden = false;
      var f = focusables()[0];
      if (f) f.focus({ preventScroll: true });
    };
    toggle.addEventListener('click', function () {
      if (isOpen()) close();
      else open();
    });
    panel.addEventListener('keydown', function (e) {
      if (!isOpen()) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        close();
      } else if (e.key === 'Tab') {
        var f = focusables();
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) {
          e.preventDefault();
          f[f.length - 1].focus();
        } else if (!e.shiftKey && document.activeElement === f[f.length - 1]) {
          e.preventDefault();
          f[0].focus();
        }
      }
    });
    document.addEventListener('click', function (e) {
      if (!isOpen()) return;
      if (e.target.closest && (e.target.closest('[data-drawer-close]') || e.target.closest('[data-sheet-close]'))) close();
    });
    // Leaving the small-screen layout while open: reset.
    window.matchMedia('(max-width: 900px)').addEventListener('change', function (m) {
      if (!m.matches) close();
    });
  }
  register('drawer', function (toggle) {
    overlayPanel(toggle, 'drawer-open', document.querySelector('.shell'));
  });
  register('sheet', function (toggle) {
    overlayPanel(toggle, 'sheet-open', toggle.closest('form') || document.body);
  });

  // ------------------------------------------------------------------ password-toggle (login page)
  // Show/hide the password: flips the input's type and the button's aria-pressed (CSS swaps the icon).
  register('password-toggle', function (wrap) {
    var input = wrap.querySelector('input');
    var btn = wrap.querySelector('.login-reveal');
    if (!input || !btn) return;
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      var label = show ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', label);
      btn.title = label;
      input.focus();
    });
  });

  // ------------------------------------------------------------------ copy
  register('copy', function (btn) {
    var status = btn.querySelector('.copy-status');
    var timer = null;
    // Large payloads carry data-copy-url instead of the text: fetch it on click. ClipboardItem with a
    // promise keeps the write inside the click's user activation (Safari requires that).
    var write = function () {
      var url = btn.getAttribute('data-copy-url');
      if (!url) return navigator.clipboard.writeText(btn.getAttribute('data-copy') || '');
      var text = fetch(url, { credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) throw new Error('copy fetch failed: ' + r.status);
        return r.text();
      });
      if (window.ClipboardItem && navigator.clipboard.write) {
        var blob = text.then(function (t) {
          return new Blob([t], { type: 'text/plain' });
        });
        return navigator.clipboard.write([new window.ClipboardItem({ 'text/plain': blob })]);
      }
      return text.then(function (t) {
        return navigator.clipboard.writeText(t);
      });
    };
    btn.addEventListener('click', function () {
      if (!navigator.clipboard) return;
      write().then(function () {
        btn.classList.add('is-copied');
        if (status) status.textContent = 'Copied';
        clearTimeout(timer);
        timer = setTimeout(function () {
          btn.classList.remove('is-copied');
          if (status) status.textContent = '';
        }, 1200);
      }).catch(function (err) {
        console.error('[pulse] copy', err);
      });
    });
  });

  // ------------------------------------------------------------------ relative-time, live-duration
  // Tick-driven rather than per-element: one 1 s timer refreshes every [data-component=relative-time]
  // ("3m ago") and [data-component=live-duration] ("running 4m 12s"). Mirrors src/web/format.ts.
  var S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function rel(ms, now) {
    var d = now - ms;
    if (d < 5 * S) return 'just now';
    if (d < M) return Math.floor(d / S) + 's ago';
    if (d < H) return Math.floor(d / M) + 'm ago';
    if (d < D) return Math.floor(d / H) + 'h ago';
    if (d < 14 * D) return Math.floor(d / D) + 'd ago';
    var t = new Date(ms);
    return t.getUTCDate() + ' ' + MONTHS[t.getUTCMonth()];
  }
  function dur(ms) {
    if (ms < 0) ms = 0;
    if (ms < S) return Math.round(ms) + 'ms';
    if (ms < 10 * S) return (ms / S).toFixed(1) + 's';
    if (ms < M) return Math.floor(ms / S) + 's';
    if (ms < H) return Math.floor(ms / M) + 'm ' + Math.floor((ms % M) / S) + 's';
    if (ms < D) return Math.floor(ms / H) + 'h ' + Math.floor((ms % H) / M) + 'm';
    return Math.floor(ms / D) + 'd ' + Math.floor((ms % D) / H) + 'h';
  }
  // ------------------------------------------------------------------ segmented controls
  // One sliding "thumb" per .segmented control (time range now, the overview's 24h/7d later). It moves
  // and resizes between options instead of the selection jumping. Positions go through CSS custom
  // properties set via the CSSOM (style.setProperty), which CSP allows, unlike style attributes.
  // Without JS, the checked option keeps its own background (see `html:not(.js)` in pulse.css).
  function placeThumb(group, animate) {
    var thumb = group.querySelector(':scope > .seg-thumb');
    var checked = group.querySelector('.seg input:checked + span');
    if (!thumb) return;
    if (!checked) {
      thumb.classList.add('is-hidden');
      return;
    }
    if (!animate) group.classList.remove('is-animated');
    thumb.classList.remove('is-hidden');
    // Measured against the group (each option's label is its own offsetParent, so offsetLeft is 0).
    var g = group.getBoundingClientRect();
    var c = checked.getBoundingClientRect();
    thumb.style.setProperty('--seg-x', c.left - g.left - group.clientLeft + 'px');
    thumb.style.setProperty('--seg-w', c.width + 'px');
    group.classList.add('has-thumb');
    if (!animate) {
      // Commit the jump, then allow transitions for later changes.
      void thumb.offsetWidth;
      group.classList.add('is-animated');
    }
  }
  // Option popovers (e.g. the "Custom" range's dates): open when the option is chosen, clicked again,
  // or activated with Enter/Space; Esc / outside click closes and returns focus to the option.
  // Choosing another option clears the popover's inputs, so presets drop from/to from the URL.
  var MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function rangeLabel(from, to) {
    // Mirrors customRangeLabel() in components/DateRangePicker.tsx.
    var p = function (v) {
      var d = v.split('T')[0].split('-');
      return { day: Number(d[2]) + ' ' + MONTHS_SHORT[Number(d[1]) - 1], time: (v.split('T')[1] || '').slice(0, 5) };
    };
    if (from && to) {
      var a = p(from);
      var b = p(to);
      return a.day === b.day ? a.day + ' ' + a.time + ' – ' + b.time : a.day + ' ' + a.time + ' – ' + b.day + ' ' + b.time;
    }
    if (from) return 'From ' + p(from).day + ' ' + p(from).time;
    if (to) return 'Until ' + p(to).day + ' ' + p(to).time;
    return null;
  }
  function initSegPopovers(group) {
    group.querySelectorAll('.seg-wrap').forEach(function (wrap) {
      var radio = wrap.querySelector('input[type=radio]');
      var label = wrap.querySelector('.seg span');
      var pop = wrap.querySelector('.seg-popover');
      var defaultLabel = label.getAttribute('data-default-label') || label.textContent;
      var previous = null; // the option checked before Custom, to revert to if no dates are applied
      group.querySelectorAll('input[type=radio]').forEach(function (r) {
        if (r.checked && r !== radio) previous = r;
      });
      group.addEventListener('change', function (e) {
        if (e.target && e.target.type === 'radio' && e.target !== radio && e.target.checked) previous = e.target;
      });
      var hasDates = function () {
        return Array.prototype.some.call(pop.querySelectorAll('input'), function (i) {
          return i.value;
        });
      };
      var openPop = function () {
        pop.classList.add('is-open');
        var first = pop.querySelector('input');
        if (first) first.focus();
      };
      var closePop = function (focusRadio) {
        if (!pop.classList.contains('is-open')) return;
        pop.classList.remove('is-open');
        // Closed without dates: Custom was never applied, so go back to the previous range.
        if (radio.checked && !hasDates() && previous) {
          previous.checked = true;
          placeThumb(group, true);
          if (focusRadio) previous.focus();
          return;
        }
        if (focusRadio) radio.focus();
      };
      // Choosing Custom (or editing its dates) must not submit by itself: stop those change events
      // before they reach the form's htmx trigger. Apply (inside the popover or the main one) submits.
      group.addEventListener('change', function (e) {
        if (e.target === radio || pop.contains(e.target)) e.stopPropagation();
      });
      var syncLabel = function () {
        var ins = pop.querySelectorAll('input[type=datetime-local]');
        var text = ins.length === 2 ? rangeLabel(ins[0].value, ins[1].value) : null;
        label.textContent = text || defaultLabel;
        wrap.querySelector('.seg').title = text ? 'Custom range: ' + text + ' UTC' : 'Custom range';
      };
      radio.addEventListener('change', function () {
        if (radio.checked) openPop();
      });
      // Clicking the already-checked option fires no change: reopen explicitly.
      wrap.querySelector('.seg').addEventListener('click', function () {
        if (radio.checked) setTimeout(openPop, 0);
      });
      radio.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          radio.checked = true;
          radio.dispatchEvent(new Event('change', { bubbles: true }));
          openPop();
        }
      });
      pop.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closePop(true);
        }
      });
      pop.addEventListener('change', syncLabel);
      if (radio.form) {
        radio.form.addEventListener('submit', function () {
          pop.classList.remove('is-open');
        });
      }
      group.addEventListener('change', function (e) {
        // Another option chosen: clear this popover's inputs (before the form reads them) and close.
        if (e.target && e.target.type === 'radio' && e.target !== radio) {
          pop.querySelectorAll('input').forEach(function (i) {
            i.value = '';
          });
          label.textContent = defaultLabel;
          closePop(false);
        }
      });
      document.addEventListener('click', function (e) {
        if (!wrap.contains(e.target)) closePop(false);
      });
    });
  }
  register('segmented', function (group) {
    initSegPopovers(group);
    var thumb = document.createElement('span');
    thumb.className = 'seg-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    group.insertBefore(thumb, group.firstChild);
    group.addEventListener('change', function () {
      placeThumb(group, true);
    });
    if ('ResizeObserver' in window) {
      new window.ResizeObserver(function () {
        placeThumb(group, false);
      }).observe(group);
    }
    placeThumb(group, false);
  });
  // Option widths depend on the web font; re-measure once it has loaded.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      document.querySelectorAll('[data-component="segmented"]').forEach(function (g) {
        placeThumb(g, false);
      });
    });
  }

  // The ticking elements are looked up again only after new content arrives (htmx:load).
  var ticking = null;
  document.addEventListener('htmx:load', function () {
    ticking = null;
  });
  setInterval(function () {
    if (document.hidden) return;
    var now = Date.now();
    ticking = ticking || document.querySelectorAll('[data-component="relative-time"], [data-component="live-duration"]');
    ticking.forEach(function (el) {
      var v;
      if (el.getAttribute('data-component') === 'relative-time') {
        v = rel(Number(el.getAttribute('data-ts')), now);
      } else {
        var until = el.getAttribute('data-until');
        v = until !== null
          ? (Number(until) - now > 0 ? 'starts in ' + dur(Number(until) - now) : 'due')
          : (el.getAttribute('data-verb') ? el.getAttribute('data-verb') + ' ' : '') + dur(now - Number(el.getAttribute('data-since')));
      }
      if (el.textContent !== v) el.textContent = v;
    });
  }, 1000);

  // ------------------------------------------------------------------ dev: layout-shift watchdog
  // PULSE_DEV=1 marks <html data-dev>. Every layout shift is logged with its sources; the running
  // total is window.__pulseCLS. Expected: 0 (Load more appends below the fold, after input).
  if (document.documentElement.hasAttribute('data-dev') && 'PerformanceObserver' in window) {
    window.__pulseCLS = 0;
    try {
      new window.PerformanceObserver(function (list) {
        list.getEntries().forEach(function (entry) {
          if (entry.hadRecentInput) return;
          window.__pulseCLS += entry.value;
          console.warn(
            '[pulse] layout shift',
            entry.value.toFixed(4),
            'total ' + window.__pulseCLS.toFixed(4),
            (entry.sources || []).map(function (src) {
              var n = src.node;
              return n && n.nodeType === 1 ? n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.split(' ').join('.') : '') : String(n && n.nodeName);
            }).join(', '),
            (entry.sources || []).slice(0, 1).map(function (src) {
              var a = src.previousRect;
              var b = src.currentRect;
              return 'first: ' + [a.x, a.y, a.width, a.height].join(',') + ' -> ' + [b.x, b.y, b.width, b.height].join(',');
            })[0] || '',
          );
        });
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {
      // layout-shift is Chromium-only
    }
  }

  // ------------------------------------------------------------------ live fingerprints
  // Live fragments carry data-fp (a hash of what they show). Refresh requests send it back; the
  // server answers 204 when nothing changed, and htmx leaves the DOM alone.
  document.addEventListener('htmx:configRequest', function (e) {
    var d = e.detail;
    var t = d && d.target;
    var fp = t && t.getAttribute && t.getAttribute('data-fp');
    if (fp) d.headers['HX-Pulse-FP'] = fp;
  });

  // ------------------------------------------------------------------ state across swaps
  // Open disclosures marked [data-keep-open][data-key] (steps, payloads, technical details) stay
  // open when a live swap replaces them, and the page doesn't scroll.
  var keepState = null;
  document.addEventListener('htmx:beforeSwap', function (e) {
    var t = e.detail && e.detail.target;
    if (!t || !t.querySelectorAll) return;
    var open = new Set();
    t.querySelectorAll('details[data-keep-open][data-key]').forEach(function (d) {
      if (d.open) open.add(d.getAttribute('data-key'));
    });
    keepState = { open: open, y: window.scrollY };
  });
  document.addEventListener('htmx:afterSettle', function () {
    if (!keepState) return;
    var st = keepState;
    keepState = null;
    if (st.open.size) {
      document.querySelectorAll('details[data-keep-open][data-key]').forEach(function (d) {
        if (st.open.has(d.getAttribute('data-key'))) d.open = true;
      });
    }
    if (Math.abs(window.scrollY - st.y) > 1) window.scrollTo(0, st.y);
  });

  // ------------------------------------------------------------------ focus across swaps
  // When htmx replaces the region holding focus (e.g. the action form re-plans after a choice),
  // put focus back on the equivalent control in the new markup instead of dropping it to <body>.
  var pendingFocus = null;
  document.addEventListener('htmx:beforeSwap', function (e) {
    var a = document.activeElement;
    var target = e.detail && e.detail.target;
    if (!a || a === document.body || !target || !target.contains(a)) return;
    var ms = a.closest('[data-component="multiselect"]');
    var msName = ms && ms.getAttribute('data-name');
    pendingFocus = msName
      ? 'details[data-name="' + cssEscape(msName) + '"] > summary'
      : a.name
        ? '[name="' + cssEscape(a.name) + '"]'
        : a.id
          ? '#' + cssEscape(a.id)
          : null;
  });
  document.addEventListener('htmx:afterSettle', function () {
    if (!pendingFocus) return;
    var el = document.querySelector(pendingFocus);
    pendingFocus = null;
    if (el && typeof el.focus === 'function') el.focus();
  });

  // ------------------------------------------------------------------ boot
  initComponents(document);
  // htmx:load fires for every piece of new content, out-of-band swaps (toasts) included.
  document.addEventListener('htmx:load', function (e) {
    initComponents(e.detail && e.detail.elt ? e.detail.elt : e.target);
  });
})();
