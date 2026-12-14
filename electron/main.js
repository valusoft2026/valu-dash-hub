'use strict';
// Valu Dash desktop app (Mac + Windows). Two ways to run:
//  • Connect to a hub — the Docker container on your server (all features: live video, 24/7 recording, AI).
//  • Run on this computer — no server needed: the hub runs inside the app (Amazon, rooms, Ring alerts and
//    snapshots, lights/sirens). It stops when you quit the app.
// The hub holds the Amazon sign-in, devices and rooms; this app is a native window onto it,
// with its own look (theme, buttons, wallpapers, favorites) saved as this screen's profile on the hub.
const { app, BrowserWindow, Tray, Menu, shell, nativeImage, clipboard, dialog, nativeTheme, ipcMain, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const CFG = path.join(app.getPath('userData'), 'client.json');
const PUBLIC = path.join(__dirname, '..', 'public');
let win = null, tray = null, loginWin = null, quitting = false;

function readCfg() { try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch (e) { return {}; } }
function writeCfg(c) { fs.mkdirSync(path.dirname(CFG), { recursive: true }); fs.writeFileSync(CFG, JSON.stringify(c, null, 2)); }
// Like Home Assistant: a home (LAN) address and an optional Internet address. The app uses the
// home address when it answers (you're on your Wi-Fi or Tailscale) and the Internet address otherwise.
const LOCAL_PORT = 47826;   // the built-in hub, so it never clashes with a Docker hub on 47823
let localHub = null;
// The Windows app is a window onto your hub; the hub itself isn't bundled in it (see desktop/package.json).
const CAN_LOCAL = fs.existsSync(path.join(__dirname, '..', 'server', 'server.js'));
async function startLocal() {
  if (localHub) return localHub;
  if (!CAN_LOCAL) throw new Error('This app connects to your Valu Dash hub — it doesn’t run one by itself.');
  Object.assign(process.env, {
    VALU_DATA: path.join(app.getPath('userData'), 'hub'), PORT: String(LOCAL_PORT), VALU_LOGIN_PORT: String(LOCAL_PORT + 1),
    VALU_WEBRTC_PORT: String(LOCAL_PORT + 2), VALU_IP: '127.0.0.1', VALU_LOCAL: '1'
  });
  const srv = require('../server/server.js');
  await srv.start();
  localHub = `http://127.0.0.1:${LOCAL_PORT}`;
  return localHub;
}
const homeHub = () => (readCfg().hub || '').replace(/\/+$/, '');
const extHub = () => (readCfg().external || '').replace(/\/+$/, '');
let active = '';
const hub = () => active || homeHub();
async function answers(origin, ms) {
  if (!origin) return false;
  try { const r = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(ms) }); const j = await r.json(); return j && j.app === 'valu-dash'; } catch (e) { return false; }
}
async function pickHub() {
  const home = homeHub(), ext = extHub();
  if (await answers(home, 1500)) active = home;
  else if (await answers(ext, 5000)) active = ext;
  else active = home;
  return active;
}

function normalizeHub(input) {
  let u = String(input || '').trim();
  if (!u) throw new Error('Enter your hub address');
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  const url = new URL(u);
  if (!url.port && url.protocol === 'http:' && !/\.(com|net|org|io|app|dev|home|me)$/i.test(url.hostname)) url.port = '47823';
  return url.origin;
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

async function loadHome() {
  if (readCfg().mode === 'local' && !CAN_LOCAL) writeCfg(Object.assign(readCfg(), { mode: '', hub: '' }));
  if (readCfg().mode === 'local') {
    try { await startLocal(); }
    catch (e) {
      dialog.showErrorBox('Valu Dash couldn’t start', `The built-in hub couldn’t start (${e.code === 'EADDRINUSE' ? 'port ' + LOCAL_PORT + ' is in use by another program' : e.message}).`);
      writeCfg(Object.assign(readCfg(), { mode: '', hub: '' }));
    }
  }
  if (!homeHub()) { active = ''; win.loadFile(path.join(__dirname, 'connect.html')); if (!CAN_LOCAL) win.webContents.once('did-finish-load', () => win && win.webContents.executeJavaScript("var b=document.getElementById('local');if(b){b.style.display='none';var n=b.nextElementSibling;if(n&&n.tagName==='P')n.style.display='none';var o=document.querySelector('.or');if(o)o.style.display='none';var q=document.querySelector('.card h1+p');if(q)q.textContent='Connect to your Valu Dash hub.';}").catch(() => {})); return buildTray(); }
  const h = await pickHub();
  win.loadURL(`${h}/?app=${process.platform}`);
  buildTray();
}
// Re-check which address to use after sleep and every minute (network changes).
async function recheck() {
  if (!win || !homeHub()) return;
  const before = active, now = await pickHub();
  if (now !== before) { win.loadURL(`${now}/?app=${process.platform}`); buildTray(); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1380, height: 900, minWidth: 900, minHeight: 620,
    title: 'Valu Dash', show: false,
    backgroundColor: isMac || isWin ? '#00000000' : '#0B0D12',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 },
    vibrancy: isMac ? 'sidebar' : undefined,
    visualEffectState: isMac ? 'active' : undefined,
    backgroundMaterial: isWin ? 'mica' : undefined,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.js') }
  });
  win.once('ready-to-show', () => win.show());
  loadHome();

  win.webContents.on('did-fail-load', async (e, code, desc, url, isMain) => {
    if (!isMain || !hub() || code === -3) return;
    const r = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Try again', 'Change hub', 'Quit'], defaultId: 0,
      message: 'Can\'t reach your Valu Dash hub',
      detail: `${hub()} didn't answer (${desc}).` + (extHub() ? `\nThe Internet address ${extHub()} didn't answer either.` : '\nAre you on your home network (or Tailscale)? To use Valu Dash away from home, add an Internet address in Settings → Remote access.')
    });
    if (r.response === 0) loadHome();
    else if (r.response === 1) { writeCfg(Object.assign(readCfg(), { hub: '', external: '', mode: '' })); loadHome(); }
    else { quitting = true; app.quit(); }
  });

  // Amazon's sign-in page is served by the hub on its sign-in port: open it in its own window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const h = hub();
    try {
      if (h && new URL(url).hostname === new URL(h).hostname && new URL(url).origin !== h) { openLogin(url); return { action: 'deny' }; }
    } catch (e) { /* ignore */ }
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const h = hub();
    if (url.startsWith('file:') || (homeHub() && url.startsWith(homeHub())) || (extHub() && url.startsWith(extHub()))) return;
    e.preventDefault(); shell.openExternal(url);
  });

  // Closing the window keeps the app in the menu bar / tray.
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
}

function openLogin(url) {
  if (loginWin) { loginWin.loadURL(url); loginWin.focus(); return; }
  loginWin = new BrowserWindow({ width: 520, height: 780, title: 'Sign in to Amazon', parent: win || undefined, autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true } });
  loginWin.loadURL(url);
  loginWin.on('closed', () => { loginWin = null; });
  // The hub's sign-in page says "close this window" once Amazon accepts the login.
  loginWin.webContents.on('did-finish-load', () => {
    loginWin && loginWin.webContents.executeJavaScript('document.body ? document.body.innerText : ""').then((t) => {
      if (/close this window|successfully|amazon alexa cookie/i.test(t || '') && loginWin) setTimeout(() => loginWin && loginWin.close(), 1500);
    }).catch(() => {});
  });
}

// ---------- connect screen <-> main ----------
ipcMain.handle('hub:local', async () => {
  try { const h = await startLocal(); writeCfg(Object.assign(readCfg(), { mode: 'local', hub: h, external: '' })); setTimeout(loadHome, 50); return { ok: true }; }
  catch (e) { return { ok: false, error: e.code === 'EADDRINUSE' ? `Port ${LOCAL_PORT} is in use by another program.` : e.message }; }
});
/* ---- This Mac's AI (Ollama): install help, open it to the network, download a model, hand the address to the hub ---- */
const { execFile } = require('child_process');
const OLL = '/Applications/Ollama.app';
const sh = (cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 30000 }, (err, out) => r(err ? '' : String(out || ''))));
const lanIp = () => { const n = require('os').networkInterfaces(); const all = []; Object.keys(n).forEach((k) => (n[k] || []).forEach((a) => { if (a.family === 'IPv4' && !a.internal) all.push({ k, a: a.address }); })); const p = all.find((x) => x.k === 'en0') || all.find((x) => /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(x.a)) || all[0]; return p ? p.a : '127.0.0.1'; };
const ollTags = async () => { try { const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2500) }); return r.ok ? ((await r.json()).models || []).map((m) => m.name) : null; } catch (e) { return null; } };
ipcMain.handle('ai:status', async () => {
  const models = await ollTags();
  return { mac: process.platform === 'darwin', installed: fs.existsSync(OLL) || models != null, running: models != null, models: models || [], url: 'http://' + lanIp() + ':11434' };
});
ipcMain.handle('ai:setup', async (e, model) => {
  if (process.platform !== 'darwin') return { error: 'Only on a Mac for now' };
  if (!fs.existsSync(OLL)) { shell.openExternal('https://ollama.com/download/mac'); return { need: 'install', msg: 'Opening the Ollama download — install it (drag to Applications), then press this button again.' }; }
  await sh('launchctl', ['setenv', 'OLLAMA_HOST', '0.0.0.0']);
  await sh('osascript', ['-e', 'quit app "Ollama"']);
  await new Promise((r) => setTimeout(r, 1500));
  await sh('open', [OLL]);
  let models = null; for (let i = 0; i < 30 && models == null; i++) { await new Promise((r) => setTimeout(r, 1000)); models = await ollTags(); }
  if (models == null) return { error: 'Ollama didn’t start — open it from Applications once, then try again.' };
  const want = String(model || 'qwen2.5:7b');
  if (!models.some((m) => m === want || m.split(':')[0] === want.split(':')[0])) {
    const r = await fetch('http://127.0.0.1:11434/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: want, stream: false }), signal: AbortSignal.timeout(3600e3) }).catch((er) => ({ ok: false, statusText: er.message }));
    if (!r.ok) return { error: 'Model download failed: ' + (r.statusText || r.status) };
  }
  return { ok: true, url: 'http://' + lanIp() + ':11434', model: want };
});
ipcMain.handle('hub:get', () => ({ mode: readCfg().mode || 'hub', hub: hub(), home: homeHub(), external: extHub(), recent: readCfg().recent || [] }));
ipcMain.handle('hub:external', (e, u) => {
  const v = String(u || '').trim().replace(/\/+$/, '');
  if (v && !/^https:\/\//i.test(v)) return { ok: false };
  writeCfg(Object.assign(readCfg(), { external: v })); buildTray(); return { ok: true };
});
ipcMain.handle('hub:test', async (e, input) => {
  const origin = normalizeHub(input);
  let r;
  try { r = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(6000) }); }
  catch (err) { throw new Error(`Nothing answered at ${origin}. Check the address and port, and that the container is running.`); }
  const j = await r.json().catch(() => null);
  if (!j || j.app !== 'valu-dash') throw new Error(`${origin} answered, but it isn't a Valu Dash hub.`);
  return { origin, version: j.version };
});
ipcMain.handle('hub:set', async (e, input) => {
  const origin = normalizeHub(input);
  const cfg = readCfg();
  cfg.hub = origin; cfg.external = ''; cfg.mode = 'hub';
  cfg.recent = [origin].concat((cfg.recent || []).filter((x) => x !== origin)).slice(0, 5);
  writeCfg(cfg);
  setTimeout(loadHome, 50);
  return { ok: true };
});
ipcMain.handle('hub:change', () => { writeCfg(Object.assign(readCfg(), { hub: '', external: '', mode: '' })); setTimeout(loadHome, 50); return { ok: true }; });
ipcMain.handle('hub:demo', () => { win.loadFile(path.join(PUBLIC, 'index.html'), { query: { app: process.platform, demo: '1' } }); return { ok: true }; });

function buildTray() {
  const h = hub();
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'build', isMac ? 'tray16.png' : 'tray.png')));
    tray.setToolTip('Valu Dash');
    if (!isMac) tray.on('click', showWindow);
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Valu Dash', click: showWindow },
    { type: 'separator' },
    { label: h ? `Hub: ${h}` + (extHub() ? (h === extHub() ? '  (away — Internet)' : '  (home network)') : '') : 'Not connected to a hub', enabled: false },
    { label: 'Copy hub address', enabled: !!h, click: () => clipboard.writeText(h) },
    { label: 'Open in browser', enabled: !!h, click: () => shell.openExternal(h) },
    { label: 'Open wall-panel view', enabled: !!h, click: () => shell.openExternal(h + '/?panel=1') },
    { label: readCfg().mode === 'local' ? 'Running on this computer — switch…' : 'Change hub…', click: () => { showWindow(); writeCfg(Object.assign(readCfg(), { hub: '', external: '', mode: '' })); loadHome(); } },
    { type: 'separator' },
    { label: 'Quit Valu Dash', click: () => { quitting = true; app.quit(); } }
  ]));
}

app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* stay in the menu bar / tray */ });

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark';
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
      { label: 'Hub', submenu: [{ label: 'Change hub…', click: () => { writeCfg(Object.assign(readCfg(), { hub: '', external: '' })); loadHome(); } }] },
      { role: 'windowMenu' }
    ]));
  }
  createWindow();
  powerMonitor.on('resume', () => setTimeout(recheck, 3000));
  setInterval(recheck, 60e3);
});
