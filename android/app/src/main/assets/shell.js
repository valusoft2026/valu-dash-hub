/* Runs inside the hub's page (and the connect screen) in the Android app, before the page's own code. Conservative
   JavaScript, like the web app: Fire TV sticks can have an old WebView.
   1. window.valuApp — the same link to the app that the Windows app has (electron/preload.js).
   2. Back — the web app keeps no browser history (it uses replaceState), so the pages you visited are remembered here.
   3. The remote — arrow keys move a focus ring to every button, OK presses it. It lives in the app and not in the web
      app, so it works with any hub version. */
(function () {
  'use strict';
  if (window.top !== window || window.__vdShell) return;
  window.__vdShell = 1;
  var TV = /[?&]tv=1\b/.test(location.search);

  /* ---------- 1. link to the app ---------- */
  var A = window.vdAndroid, wait = {}, seq = 0;
  // a WebView from before 2020 has no message channel: the same messages go through prompt(), which the app answers without showing it
  if (!A && /; wv\)/.test(navigator.userAgent)) {
    A = { postMessage: function (m) { window.prompt('vdAndroid', m); } };
    window.__vdReply = function (m) { if (A.onmessage) A.onmessage({ data: m }); };
  }
  function ask(cmd, arg) {
    return new Promise(function (ok, no) {
      if (!A) return no(new Error('This device’s WebView is too old — update “Android System WebView”.'));
      var id = ++seq; wait[id] = [ok, no];
      A.postMessage(JSON.stringify({ id: id, cmd: cmd, arg: arg == null ? '' : String(arg) }));
    });
  }
  function tell(cmd, arg) { if (A) A.postMessage(JSON.stringify({ id: 0, cmd: cmd, arg: arg })); }
  if (A) {
    A.onmessage = function (e) {
      var m = JSON.parse(e.data), w = wait[m.id]; if (!w) return; delete wait[m.id];
      if ('error' in m) w[1](new Error(m.error)); else w[0](m.ok);
    };
    window.valuApp = {
      platform: 'android',
      getHub: function () { return ask('getHub'); },
      testHub: function (a) { return ask('testHub', a); },
      setHub: function (a) { return ask('setHub', a); },
      changeHub: function () { return ask('changeHub'); },
      setExternal: function (u) { return ask('setExternal', u); },
      demo: function () { return ask('demo'); }
    };
  }

  function $(s) { return document.querySelector(s); }
  function all(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function has(c) { return !!document.body && document.body.classList.contains(c); }

  /* ---------- 2. Back ---------- */
  var trail = [], here = null, going = false;
  function note() {
    var h = location.hash || '#/home'; if (h === here) return;
    if (here != null && !going) { trail.push(here); if (trail.length > 60) trail.shift(); }
    going = false; here = h;
  }
  ['replaceState', 'pushState'].forEach(function (k) {
    var f = history[k]; history[k] = function () { var r = f.apply(history, arguments); note(); return r; };
  });
  window.addEventListener('hashchange', note);

  function shown(el) {
    if (!el || (el.closest && el.closest('[aria-hidden="true"],[inert]'))) return false;
    var r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return false;
    var s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05;
  }
  var CLOSE = '[data-act="close"],.scf-x,[data-act$="-close"],[data-act^="close"],[aria-label^="Close"],[aria-label="Done"],[data-act$="-cancel"]';
  // what is open on top of the page: a menu, a pop-up, a device's panel, the camera wall…
  function layer() {
    var m = $('#ctxmenu'); if (m && shown(m)) return m;
    var e = document.elementFromPoint(innerWidth / 2, innerHeight / 2), top = null;
    for (; e && e !== document.body && e !== document.documentElement; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') top = e;
    if (top && top.id === 'scrim') return $('#drawer');
    if (!top) return has('drawer-open') ? $('#drawer') : null;
    var r = top.getBoundingClientRect();
    return r.width * r.height > innerWidth * innerHeight * 0.45 || top.getAttribute('role') === 'dialog' || top.id === 'drawer' ? top : null;
  }
  function esc() {
    var t = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
  }
  window.__vdBack = function () {
    if (adjusting) { adjust(false); return true; }
    if (!window.valuApp || !$('#page')) return false;   // the connect screen
    var sv = $('#saver'); if (sv && sv.classList.contains('show')) { sv.click(); return true; }
    if (has('gated') || has('wizzing')) return false;    // sign-in and first set-up: leave the app
    var L = layer();
    if (L) {
      if (L.id === 'drawer') { var sc = $('#scrim'); if (sc) sc.click(); return true; }
      if (L.id !== 'ctxmenu' && L.id !== 'clippop' && L.id !== 'camwall') {
        var x = all(CLOSE, L).filter(shown)[0]; if (x) { x.click(); return true; }
      }
      esc(); if (layer() !== L) return true;
    }
    if (trail.length) { going = true; location.hash = trail.pop(); return true; }
    if (here && here !== '#/home') { going = true; location.hash = '#/home'; return true; }
    return false;
  };

  /* ---------- screen stays on while a camera is open ---------- */
  var awake = false;
  setInterval(function () {
    if (document.hidden || !document.body) return;
    var on = /^#\/(cam|cameras)\b/.test(location.hash) || !!$('#camwall') || all('video').some(function (v) { return !v.paused && !v.ended && shown(v); });
    if (on !== awake) { awake = on; tell('awake', on ? '1' : '0'); }
  }, 2000);

  /* ---------- 3. the remote ---------- */
  var adjusting = false;
  function adjust() {}
  if (!TV) return;
  try { if (!localStorage.getItem('vd.screen')) localStorage.setItem('vd.screen', 'TV'); } catch (e) {}   // the name offered at sign-in

  // A 1080p TV is only 960 points wide to a web page, which is the squeezed layout. 1280 gives the full one, still readable from a sofa.
  var css = document.createElement('style');
  css.textContent = '#vdring{box-sizing:border-box;position:fixed;z-index:2147483647;pointer-events:none;border:3px solid #fff;border-radius:14px;box-shadow:0 0 0 3px #FF8A3D,0 0 22px 4px rgba(255,138,61,.65);display:none;transition:left .09s,top .09s,width .09s,height .09s}' +
    '#vdring.adj{border-color:#FFB547;box-shadow:0 0 0 5px #FF8A3D,0 0 30px 8px rgba(255,138,61,.9)}' +
    'html body.tv :focus,html body.tv :focus-visible{outline:none!important}';
  function ready() {
    var v = $('meta[name=viewport]'); if (v) v.setAttribute('content', 'width=1280');
    document.head.appendChild(css); document.body.classList.add('tv'); document.body.appendChild(ring);
  }
  var ring = document.createElement('div'); ring.id = 'vdring'; ring.setAttribute('aria-hidden', 'true');
  if (document.body) ready(); else document.addEventListener('DOMContentLoaded', ready);

  var SEL = 'button,a[href],input:not([type=hidden]),select,textarea,summary,video[controls],[role=button],[role=switch],[role=menuitem],[role=tab],[role=slider][tabindex],[data-act],[tabindex]:not([tabindex="-1"])';
  var cur = null, curRect = null, curSig = '', curSide = false;

  function isText(e) { return !!e && (e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file|image)$/.test(e.type))); }
  function isSlide(e) { return !!e && ((e.tagName === 'INPUT' && e.type === 'range') || e.getAttribute('role') === 'slider'); }
  // the box to draw the ring around: an invisible input belongs to the label you see
  function boxOf(e) {
    var r = e.getBoundingClientRect();
    if (e.tagName === 'INPUT' && /^(range|checkbox|radio|file|color)$/.test(e.type)) {
      var l = e.closest('label'), q = l && l.getBoundingClientRect();
      if (q && q.width && (/^(checkbox|radio)$/.test(e.type) || r.width < 12 || r.height < 12 || +getComputedStyle(e).opacity < 0.1)) return q;
    }
    return r;
  }
  function usable(e, fading) {   // fading: a button just drawn again starts see-through
    if (e.disabled || e.id === 'scrim' || e.id === 'saver' || e.closest('[aria-hidden="true"],[inert]')) return null;
    for (var d = e.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) if (!(e.tagName === 'SUMMARY' && e.parentElement === d)) return null;   // in a folded section
    var r = boxOf(e); if (r.width < 6 || r.height < 6) return null;
    var s = getComputedStyle(e); if (s.visibility === 'hidden' || s.display === 'none') return null;
    if (!fading && +s.opacity < 0.05 && !(e.tagName === 'INPUT' || e.classList.contains('hit'))) return null;
    return r;
  }
  // on the screen but under something else
  function fixedOf(e) { for (; e && e !== document.body; e = e.parentElement) if (e.classList.contains('docked') || getComputedStyle(e).position === 'fixed') return e; return null; }   // .docked: the rooms under Home
  function covered(e, r, root) {
    var pts = [[0.5, 0.5], [0.12, 0.5], [0.88, 0.5], [0.5, 0.15], [0.5, 0.85]], any = false, sc = scroller(e).getBoundingClientRect(), my = r.top + r.height / 2;
    if (sc.height < innerHeight * 1.5 && (my < sc.top || my > sc.bottom)) return false;   // scrolled out of its own list, not hidden: scrolling brings it out
    for (var i = 0; i < pts.length; i++) {
      var x = r.left + r.width * pts[i][0], y = r.top + r.height * pts[i][1];
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      any = true;
      var t = document.elementFromPoint(x, y); if (!t) continue;
      if (t === e || e.contains(t) || t.contains(e)) return false;
      var l = e.closest('label'); if (l && l.contains(t)) return false;
      if (!root) { var bar = fixedOf(t); if (bar && bar !== fixedOf(e)) return false; }   // under a bar at the edge (the rooms, the demo notice): scrolling brings it out
    }
    return any;
  }
  function scroller(e) {
    for (e = e && e.parentElement; e && e !== document.body; e = e.parentElement) {
      var s = getComputedStyle(e);
      if (/(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 4) return e;
    }
    return document.scrollingElement || document.documentElement;
  }
  function list(root) {
    var out = [];
    all(SEL, root || document).forEach(function (e) {
      if (e === ring) return;
      var r = usable(e); if (!r || covered(e, r, root)) return;
      out.push({ e: e, r: r });
    });
    return out;
  }
  function sig(e) {
    var s = e.tagName; ['data-act', 'data-id', 'data-k', 'data-v', 'data-page', 'data-input', 'data-chev', 'data-puck', 'data-key', 'name', 'id', 'href'].forEach(function (a) { var v = e.getAttribute(a); if (v) s += '|' + a + '=' + v; });
    return s + '|' + (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30).replace(/\d+/g, '#');
  }
  function place() {
    if (!cur) { ring.style.display = 'none'; return; }
    var r = boxOf(cur), p = 6;
    curRect = r; ring.className = adjusting ? 'adj' : '';
    ring.style.display = 'block';
    ring.style.left = r.left - p + 'px'; ring.style.top = r.top - p + 'px';
    ring.style.width = r.width + 2 * p + 'px'; ring.style.height = r.height + 2 * p + 'px';
    ring.style.borderRadius = Math.min(26, (parseFloat(getComputedStyle(cur).borderTopLeftRadius) || 10) + p) + 'px';
  }
  function focus(e, quiet) {
    adjusting = false; cur = e;
    if (!e) return place();
    if (isText(e)) { if (document.activeElement !== e && document.activeElement) document.activeElement.blur(); }   // only OK opens the keyboard
    else {
      if (e.tabIndex < 0) e.setAttribute('tabindex', '-1');
      try { e.focus({ preventScroll: true }); } catch (x) { e.focus(); }
    }
    curSig = sig(e); curSide = inSide(e);
    if (!quiet) {
      var r = boxOf(e), q = scroller(e).getBoundingClientRect(), hi = Math.max(0, q.top), lo = Math.min(innerHeight, q.bottom), m = Math.min(50, (lo - hi) / 6);
      if (r.top < hi + m || r.bottom > lo - m || r.left < 8 || r.right > innerWidth - 8) e.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
    place();
  }
  function inSide(e) { return !!(e.closest && e.closest('#side,.side')); }
  function move(dir) {
    var root = layer(), L = list(root);
    if (!L.length) return;
    if (cur && !document.contains(cur) && curRect) { var same = again(curSig, curRect); if (same) focus(same, true); }
    var gone = !cur || !document.contains(cur) || (root && !root.contains(cur));
    if (gone) return focus(first(L, root));
    var c = boxOf(cur), cx = (c.left + c.right) / 2, cy = (c.top + c.bottom) / 2, best = null, bs = 1e9, v = dir === 'up' || dir === 'down', side = inSide(cur);
    var bar0 = v && !root ? fixedOf(cur) : null;
    L.forEach(function (o) {
      if (o.e === cur) return;
      var r = o.r, x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, gap, off, mid;
      var nest = cur.contains(o.e) || o.e.contains(cur);
      if (dir === 'right') { if (x <= cx + 2 || (!nest && r.left < c.left + 2)) return; gap = r.left - c.right; }
      if (dir === 'left') { if (x >= cx - 2 || (!nest && r.right > c.right - 2)) return; gap = c.left - r.right; }
      if (dir === 'down') { if (y <= cy + 2 || (!nest && r.top < c.top + 2)) return; gap = r.top - c.bottom; }
      if (dir === 'up') { if (y >= cy - 2 || (!nest && r.bottom > c.bottom - 2)) return; gap = c.top - r.bottom; }
      if (v) { off = Math.max(0, r.left - c.right, c.left - r.right); mid = Math.abs(x - cx); }
      else { off = Math.max(0, r.top - c.bottom, c.top - r.bottom); mid = Math.abs(y - cy); }
      if (!v && off > 0 && off > Math.max(gap, 0) * 2 + 60 && !(side !== inSide(o.e))) return;   // "right" never jumps to another row far below
      var s = Math.max(0, gap) + off * (v ? 2 : 4) + mid * (v ? 0.3 : 0.6) + (v && side !== inSide(o.e) ? 4000 : 0);
      if (v && !root && s < bs) { var b1 = fixedOf(o.e); if (b1 && b1 !== bar0) s += 2000; }   // up and down follow the page first, then the bars over it
      if (s < bs) { bs = s; best = o.e; }
    });
    if (best && !(v && bs >= 4000)) return focus(best);
    // nothing that way: scroll, so text without buttons can be read too
    if (v) { var sc = scroller(cur); sc.scrollTop += (dir === 'down' ? 1 : -1) * innerHeight * 0.5; place(); }
  }
  function first(L, root) {
    var txt = root && L.filter(function (o) { return isText(o.e) && o.r.top >= 0 && o.r.bottom <= innerHeight; })[0]; if (txt && /^(gate|wiz|f)$/.test(root.id)) return txt.e;
    if (curRect && !root) {   // the page was drawn again: the nearest thing to where you were
      var b = null, d = 1e9, M = L.filter(function (o) { return inSide(o.e) === curSide; }); (M.length ? M : L).forEach(function (o) { var q = Math.abs(o.r.left - curRect.left) + Math.abs(o.r.top - curRect.top); if (q < d) { d = q; b = o.e; } }); return b;
    }
    var on = L.filter(function (o) { return o.r.top >= 0 && o.r.bottom <= innerHeight && !inSide(o.e); });
    return ((on.length ? on : L).sort(function (a, b) { return (a.r.top - b.r.top) || (a.r.left - b.r.left); })[0] || {}).e;
  }

  adjust = function (on) { adjusting = on; place(); };
  var chg = null;
  function slide(d) {   // brightness, volume…: a twentieth of the way per press
    var e = cur, min = +(e.min || 0), max = +(e.max || 100), st = +e.step || 1, by = Math.max(st, Math.round((max - min) / 20 / st) * st);
    e.value = Math.max(min, Math.min(max, +e.value + d * by));
    e.dispatchEvent(new Event('input', { bubbles: true }));
    clearTimeout(chg); chg = setTimeout(function () { e.dispatchEvent(new Event('change', { bubbles: true })); }, 350);
    setTimeout(place, 0);
  }
  var DIR = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  window.addEventListener('keydown', function (e) {
    if (!e.isTrusted) return;
    var d = DIR[e.key], sv = $('#saver');
    if (sv && sv.classList.contains('show')) { e.preventDefault(); e.stopImmediatePropagation(); sv.click(); return; }
    var ae = document.activeElement;
    if (ae && ae !== cur && ae !== document.body && ae.matches && ae.matches(SEL)) { cur = ae; curRect = boxOf(ae); curSig = sig(ae); curSide = inSide(ae); adjusting = false; }   // the page moved the focus itself
    if (adjusting && cur && document.contains(cur)) {
      if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); adjust(false); return; }
      if (d && cur.tagName === 'INPUT') { e.preventDefault(); e.stopImmediatePropagation(); slide(d === 'up' || d === 'right' ? 1 : -1); return; }
      if (d) { setTimeout(place, 0); return; }   // the page's own sliders know the arrow keys
    }
    if (d) {
      if (isText(cur) && cur === ae && (d === 'left' || d === 'right') && cur.value) {   // inside what you typed the arrows move the cursor, until its end
        var at = null; try { at = cur.selectionStart; } catch (x) {}
        if (at != null && (d === 'left' ? at > 0 : at < cur.value.length)) return;
      }
      e.preventDefault(); e.stopImmediatePropagation(); move(d); return;
    }
    if (e.key === 'Enter' && cur && document.contains(cur)) {
      if (isSlide(cur)) { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) adjust(true); return; }
      if (isText(cur) && cur !== ae) { e.preventDefault(); e.stopImmediatePropagation(); cur.focus(); return; }   // opens the keyboard
      if (isText(cur) || cur.tagName === 'SELECT') return;   // Enter in the field / the list of choices
      e.preventDefault(); e.stopImmediatePropagation();
      if (!e.repeat) { cur.click(); setTimeout(keep, 60); }
    }
  }, true);

  // the hub's pages are drawn again on every live update: find the same button again, so the ring stays where it was
  function again(was, r) {
    var b = null, d = 1e9;
    all(SEL).forEach(function (e) { if (sig(e) !== was) return; var q = usable(e, true); if (!q) return; var k = Math.abs(q.left - r.left) + Math.abs(q.top - r.top); if (k < d) { d = k; b = e; } });
    return b;
  }
  var behind = null;   // where the ring was before something opened over the page
  function keep() {
    var L = layer(); if (L && L.id === 'saver') return;
    if (!L && behind) { var w0 = again(behind.sig, behind.rect); behind = null; if (w0) { focus(w0); return; } }
    if (cur && !document.contains(cur)) {
      var adj = adjusting, b = again(curSig, curRect);
      if (b) { focus(b, true); adjusting = adj; } else { cur = null; adjusting = false; }
    }
    if (cur && !usable(cur, true)) { cur = null; adjusting = false; }
    if (L && ring.style.display !== 'none' && !(cur && L.contains(cur))) {
      var l = list(L); if (!behind && curRect) behind = { sig: curSig, rect: curRect };
      if (l.length) focus(first(l, L), true);
    }
    else if (!cur && curRect && ring.style.display !== 'none') { var p = list(null); if (p.length) focus(first(p, null), true); }
    place();
  }
  setInterval(function () { if (!document.hidden && document.body) keep(); }, 300);
  window.addEventListener('scroll', place, true);
})();
