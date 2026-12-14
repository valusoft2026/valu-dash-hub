'use strict';
// Runs the website's own picture rules (kindPic + the picture catalogue from public/index.html) on the hub,
// so the native apps show exactly the same picture for every device as the web page does — one set of rules, not two.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let fn = null, loadedAt = 0, mtime = 0;
function load() {
  const file = path.join(__dirname, '..', 'public', 'index.html');
  let st; try { st = fs.statSync(file); } catch (e) { return null; }
  if (fn && st.mtimeMs === mtime) return fn;
  const src = fs.readFileSync(file, 'utf8');
  const grab = (startRe, endRe) => { const a = src.search(startRe); if (a < 0) return ''; const rest = src.slice(a); const b = rest.search(endRe); return b < 0 ? '' : rest.slice(0, b); };
  const have = grab(/var KINDS_HAVE = /, /\n/);
  const kp = grab(/function kindPic\(d\) \{/, /\n\}\n/) + '\n}';
  const cat = grab(/var KIND_ALL = \[/, /\nvar KIND_OK = /);
  const ok = grab(/var KIND_OK = \{\};/, /\n/);
  if (!kp || !cat) return null;
  const ctx = { lp: (k, d) => d, assign: Object.assign, console: { log() {} } };
  try {
    vm.createContext(ctx);
    vm.runInContext(have + '\n' + cat + '\n' + ok + '\n' + kp + '\nthis.kindPic = kindPic; this.KIND_ALL = KIND_ALL; this.KIND_ON = KIND_ON;', ctx, { timeout: 2000 });
    fn = ctx; mtime = st.mtimeMs; loadedAt = Date.now();
    return fn;
  } catch (e) { console.warn('[pics] could not load the picture rules:', e.message); return null; }
}
/** The picture a device shows (and the lit version when it is on), as paths under the hub, e.g. "kinds/n01o.png". */
function picFor(d) {
  const c = load(); if (!c || !d) return null;
  try {
    const off = c.kindPic(Object.assign({}, d, { on: false }));
    const on = c.kindPic(Object.assign({}, d, { on: true }));
    return off || on ? { off: off || on, on: on || off } : null;
  } catch (e) { return null; }
}
/** Every picture you can choose, grouped like the web picker: [{ id, cat, label }] */
function catalogue() { const c = load(); return c ? c.KIND_ALL.map((x) => ({ id: x[0], cat: x[1], label: x[2] })) : []; }
module.exports = { picFor, catalogue };
