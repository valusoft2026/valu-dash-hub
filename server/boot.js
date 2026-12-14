'use strict';
// Starts the hub. Two copies of the hub's code can exist:
//   • the one built into the Docker image (this folder), and
//   • a newer one that Settings → Updates downloaded into <data>/app/<version>.
// The newer of the two runs. An installed copy that stops within 90 seconds of starting, twice, is marked bad and the
// built-in copy runs instead — so a bad update can't leave the house without a hub.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BAKED = path.join(__dirname, '..');
const DATA = process.env.VALU_DATA || path.join(BAKED, 'data');
const APPS = path.join(DATA, 'app');
const STATE = path.join(APPS, 'current.json');
const RESTART = 75;          // the hub ends with this code after installing an update: start again with the new copy
const SETTLE = 90e3;

const cmpVer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const readState = () => { const s = readJson(STATE) || {}; return { version: s.version || '', dir: s.dir || '', bad: Array.isArray(s.bad) ? s.bad : [], fails: +s.fails || 0, at: s.at || 0 }; };
const writeState = (s) => { try { fs.mkdirSync(APPS, { recursive: true }); fs.writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 1)); fs.renameSync(STATE + '.tmp', STATE); } catch (e) { console.error('[boot] could not save the update state:', e.message); } };
const bakedVersion = () => (readJson(path.join(BAKED, 'package.json')) || {}).version || '0';

function pick() {
  const s = readState(), base = bakedVersion();
  if (!s.version || !/^[\w.-]+$/.test(s.dir) || s.bad.indexOf(s.version) >= 0) return { root: BAKED, version: base, installed: false };
  const root = path.join(APPS, s.dir), pkg = readJson(path.join(root, 'package.json'));
  if (!pkg || pkg.version !== s.version || !fs.existsSync(path.join(root, 'server', 'server.js')) || !fs.existsSync(path.join(root, 'public', 'index.html'))) return { root: BAKED, version: base, installed: false };
  if (cmpVer(s.version, base) <= 0) return { root: BAKED, version: base, installed: false };   // the image was rebuilt with something newer
  return { root, version: s.version, installed: true };
}

let child = null, stopping = false;
function run() {
  const p = pick(), started = Date.now();
  console.log(`[boot] starting Valu Dash ${p.version} (${p.installed ? 'installed update' : 'built in'})`);
  const env = Object.assign({}, process.env, { VALU_BOOT: '1', VALU_BAKED: BAKED, VALU_DATA: DATA,
    NODE_PATH: [path.join(BAKED, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) });
  if (!env.VALU_MODEL) env.VALU_MODEL = path.join(BAKED, 'models', 'yolox_tiny.onnx');
  child = spawn(process.execPath, [path.join(p.root, 'server', 'server.js')], { stdio: 'inherit', env, detached: true });   // its own process group, so its helpers (video engine, recorders) can be ended with it
  const pid = child.pid, sweep = () => { try { process.kill(-pid, 'SIGKILL'); } catch (e) { /* nothing left */ } };
  let settled = null;
  if (p.installed) settled = setTimeout(() => { const s = readState(); if (s.fails) { s.fails = 0; writeState(s); } }, SETTLE);
  child.on('error', (e) => { console.error('[boot] could not start the hub:', e.message); });
  child.on('exit', (code, sig) => {
    child = null; if (settled) clearTimeout(settled);
    sweep();
    if (stopping) process.exit(0);
    if (code === RESTART) { console.log('[boot] restarting for an update'); return setTimeout(run, 500); }
    if (p.installed && Date.now() - started < SETTLE) {
      const s = readState(); s.fails = (s.fails || 0) + 1;
      if (s.fails >= 2) { s.bad.push(s.version); s.fails = 0; console.error(`[boot] Valu Dash ${p.version} stopped right after starting, twice. Going back to the built-in ${bakedVersion()}.`); }
      else console.error(`[boot] Valu Dash ${p.version} stopped right after starting (${code == null ? sig : 'code ' + code}); trying once more.`);
      writeState(s); return setTimeout(run, 1500);
    }
    process.exit(code == null ? 1 : code);     // anything else: end, and Docker starts the container again as before
  });
}
['SIGTERM', 'SIGINT'].forEach((sg) => process.on(sg, () => { stopping = true; if (child) { const pid = child.pid; try { process.kill(-pid, sg); } catch (e) { try { child.kill(sg); } catch (e2) { /* gone */ } } setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch (e) { /* gone */ } process.exit(0); }, 8e3).unref(); } else process.exit(0); }));

if (require.main === module) run();
module.exports = { pick, cmpVer, RESTART };
