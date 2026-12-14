'use strict';
// Cloud copies of camera recordings: OneDrive, iCloud Drive, Google Drive, Dropbox, Box (through rclone).
// Footage is still recorded to the hub's own drive first; finished 5-minute pieces (or only the ones with
// something happening in them) are copied up in the background, optionally made smaller first, and the
// oldest cloud copies are removed when the size limit, the keep-days or the monthly internet budget is reached.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const safeName = require('./cameras').safeName;
const RCLONE = process.env.RCLONE || 'rclone';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const KINDS = {
  onedrive: { name: 'OneDrive', oauth: true },
  iclouddrive: { name: 'iCloud Drive', oauth: false },
  drive: { name: 'Google Drive', oauth: true },
  dropbox: { name: 'Dropbox', oauth: true },
  box: { name: 'Box', oauth: true }
};
// Video rate used for each "make it smaller" choice (Mbps, video + sound).
const QUALITY = { same: { label: 'As recorded', h: 0 }, '1080': { label: '1080p', h: 1080, mbps: 3.0 }, '720': { label: '720p', h: 720, mbps: 1.3 }, '480': { label: '480p', h: 480, mbps: 0.65 } };
const QORDER = ['same', '1080', '720', '480'];   // (number-like keys would otherwise sort first)
const SEG = 300;   // seconds in one recorded piece
const pad = (n) => String(n).padStart(2, '0');
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const month = (t) => ymd(t).slice(0, 7);

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, (opts && opts.timeout) || 600e3);
    p.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', (e) => { clearTimeout(to); reject(e.code === 'ENOENT' ? new Error(cmd + ' is not installed in the hub — rebuild the hub') : e); });
    p.on('exit', (code) => { clearTimeout(to); code ? reject(new Error(tidy(err) || cmd + ' failed')) : resolve(out); });
  });
}
function tidy(e) {
  const all = String(e || '');
  // 0.7.215: Google's "Drive API is off in your Google Cloud project" — say what to do instead of "accessNotConfigured"
  if (/accessNotConfigured|SERVICE_DISABLED|has not been used in project|drive\.googleapis\.com.*disabled/i.test(all)) {
    const pr = /project[= ](\d{4,})/i.exec(all);
    return 'Google Drive is turned off in your Google Cloud project' + (pr ? ' (' + pr[1] + ')' : '') + ' — open console.cloud.google.com/apis/library/drive.googleapis.com' + (pr ? '?project=' + pr[1] : '') + ', press Enable, wait a minute, then press Test connection';
  }
  const l = all.trim().split('\n').filter((x) => x.trim()).pop() || '';
  return l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s*/, '').replace(/^(ERROR|NOTICE|Failed to \w+):?\s*/i, '').slice(0, 240);
}

class Cloud extends EventEmitter {
  constructor(store, cams, ai, dataDir) {
    super();
    this.store = store; this.cams = cams; this.ai = ai;
    this.dir = path.join(dataDir, 'cloud'); fs.mkdirSync(this.dir, { recursive: true });
    this.conf = path.join(this.dir, 'rclone.conf');
    this.auths = new Map();      // pending sign-ins
    this.state = new Map();      // target id -> { busy, error, needsSignIn, sent, skipped, lastAt }
    this.queue = this.readJson('queue.json', []);
    this.working = false;
    cams.on('filed', (f) => this.onFiled(f));
    setInterval(() => this.pump(), 20e3);
    setInterval(() => this.targets().forEach((t) => this.prune(t).catch(() => {})), 3600e3);
    setTimeout(() => this.pump(), 15e3);
  }

  // ---------- settings ----------
  get cfg() { return Object.assign({ targets: [], speed: null }, this.store.config.cloud || {}); }
  save(patch) { this.store.saveConfig({ cloud: Object.assign({}, this.cfg, patch) }); this.emit('update'); }
  targets() { return this.cfg.targets; }
  target(id) { const t = this.targets().find((x) => x.id === id); if (!t) throw new Error('That cloud isn’t set up'); return t; }
  st(id) { if (!this.state.has(id)) this.state.set(id, { sent: 0, skipped: 0 }); return this.state.get(id); }
  readJson(n, d) { try { return JSON.parse(fs.readFileSync(path.join(this.dir, n), 'utf8')); } catch (e) { return d; } }
  writeJson(n, v) { const p = path.join(this.dir, n); fs.writeFileSync(p + '.tmp', JSON.stringify(v)); fs.renameSync(p + '.tmp', p); }
  index(id) { return this.readJson('index-' + id + '.json', { files: [], months: {} }); }
  rc(args) { return run(RCLONE, ['--config', this.conf].concat(args), { timeout: 3600e3 }); }

  status() {
    const now = Date.now(), m = month(now);
    return {
      kinds: Object.keys(KINDS).map((k) => ({ id: k, name: KINDS[k].name, oauth: KINDS[k].oauth })),
      quality: QORDER.map((k) => ({ id: k, label: QUALITY[k].label })),
      speed: this.cfg.speed,
      targets: this.targets().map((t) => {
        const ix = this.index(t.id), s = this.st(t.id);
        const used = ix.files.reduce((a, f) => a + f.size, 0);
        return Object.assign({}, t, {
          kindName: (KINDS[t.kind] || {}).name || t.kind, usedGB: +(used / 1e9).toFixed(2), files: ix.files.length,
          oldest: ix.files.length ? ix.files[0].t : null, sentMonthGB: +(((ix.months || {})[m] || 0) / 1e9).toFixed(2),
          waiting: this.queue.filter((q) => q.tid === t.id).length, busy: !!s.busy, error: s.error || '', needsSignIn: !!t.needsSignIn,
          sent: s.sent, skipped: s.skipped, lastAt: s.lastAt || null, paused: t.monthGB > 0 && ((ix.months || {})[m] || 0) >= t.monthGB * 1e9 ? 'Monthly internet budget reached — uploads resume on the 1st' : ''
        });
      })
    };
  }

  // ---------- signing in ----------
  // OneDrive / Google Drive / Dropbox / Box: rclone's sign-in page. The provider sends the browser back to
  // "localhost", which can't load on your phone or Mac — you paste that address here and the hub finishes it.
  async authStart(kind, back, opts) {
    if (!KINDS[kind] || !KINDS[kind].oauth) throw new Error('Unknown cloud');
    // Google Drive with the hub's own Google sign-in (the one Calendar uses): Google sends you straight back to
    // the hub, so there's no "can't connect" page and nothing to paste.
    const g = this.gcal && this.gcal.cfg();
    if (kind === 'drive' && g && g.clientId && g.clientSecret && /^https:\/\/[^/]+\/api\/gcal\/callback$/.test(back || '')) {
      const state = 'drv' + crypto.randomBytes(10).toString('hex');
      this.driveAuth = { state, back, opts: opts || {}, t: Date.now() };
      const q = new URLSearchParams({ client_id: g.clientId, redirect_uri: back, state, response_type: 'code', scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent' });
      return { authId: 'drive-direct', url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q, name: KINDS.drive.name, auto: true };
    }
    this.auths.forEach((a) => { try { a.proc.kill(); } catch (e) { /* gone */ } }); this.auths.clear();
    const id = crypto.randomBytes(6).toString('hex');
    const proc = spawn(RCLONE, ['authorize', kind, '--auth-no-open-browser'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const a = { id, kind, proc, out: '', done: null };
    a.done = new Promise((resolve) => proc.on('exit', resolve));
    proc.on('error', () => {});
    const grab = (d) => { a.out += d; };
    proc.stdout.on('data', grab); proc.stderr.on('data', grab);
    this.auths.set(id, a);
    setTimeout(() => { if (this.auths.get(id) === a) { try { proc.kill(); } catch (e) { /* gone */ } this.auths.delete(id); } }, 15 * 60e3);
    let local = '';
    for (let i = 0; i < 40 && !local; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const m = /http:\/\/127\.0\.0\.1:53682\/auth\?state=[\w-]+/.exec(a.out); if (m) local = m[0];
      if (proc.exitCode != null) break;
    }
    if (!local) throw new Error(tidy(a.out) || 'Couldn’t start the sign-in (is rclone installed? rebuild the hub)');
    const r = await fetch(local, { redirect: 'manual' });
    const url = r.headers.get('location');
    if (!url) throw new Error('The sign-in page didn’t open');
    return { authId: id, url, name: KINDS[kind].name };
  }
  isDriveState(st) { return !!(this.driveAuth && st && st === this.driveAuth.state && Date.now() - this.driveAuth.t < 30 * 60e3); }
  async driveFinish(code) {
    const A = this.driveAuth; this.driveAuth = null;
    if (!A) throw new Error('That sign-in expired — start again');
    const g = this.gcal.cfg();
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, code, grant_type: 'authorization_code', redirect_uri: A.back }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Google: ' + (j.error_description || j.error || r.status));
    if (!j.refresh_token) throw new Error('Google didn’t give a lasting sign-in — remove Valu Dash at myaccount.google.com/permissions and try again');
    const token = JSON.stringify({ access_token: j.access_token, token_type: 'Bearer', refresh_token: j.refresh_token, expiry: new Date(Date.now() + (j.expires_in || 3600) * 1000).toISOString() });
    const tid = 'c' + crypto.randomBytes(4).toString('hex');
    await this.configWalk(['config', 'create', tid, 'drive', 'client_id', g.clientId, 'client_secret', g.clientSecret, 'scope', 'drive.file', 'token', token, 'config_refresh_token', 'false', '--non-interactive']);
    return this.addTarget(tid, 'drive', A.opts);
  }
  async authFinish(authId, pasted, opts) {
    const a = this.auths.get(authId); if (!a) throw new Error('That sign-in expired — start again');
    let u; try { u = new URL(String(pasted).trim()); } catch (e) { throw new Error('Paste the whole address from the page that wouldn’t load (it starts with http://localhost or http://127.0.0.1)'); }
    if (!u.searchParams.get('code')) throw new Error(u.searchParams.get('error_description') || u.searchParams.get('error') || 'That address has no sign-in code in it');
    try { await fetch('http://127.0.0.1:53682/' + u.search); } catch (e) { /* rclone closes the page */ }
    await Promise.race([a.done, new Promise((r) => setTimeout(r, 20e3))]);
    this.auths.delete(authId);
    const m = /--->\s*([\s\S]*?)\s*<---End paste/.exec(a.out);
    if (!m) throw new Error(tidy(a.out) || 'The cloud didn’t accept the sign-in — try again');
    const tid = 'c' + crypto.randomBytes(4).toString('hex');
    // 0.7.214: the sign-in helper still held its local port, so rclone's "refresh the token now" step couldn't start its
    // own helper ("bind: address already in use") — stop every helper first, and don't refresh a token we just got.
    this.auths.forEach((x) => { try { x.proc.kill(); } catch (e) { /* gone */ } }); this.auths.clear(); try { a.proc.kill(); } catch (e) { /* gone */ }
    await this.configWalk(['config', 'create', tid, a.kind, 'token', m[1].trim(), 'config_refresh_token', 'false', '--non-interactive']);
    return this.addTarget(tid, a.kind, opts);
  }
  // iCloud Drive: Apple ID + password, then the 6-digit code from your iPhone/Mac.
  async icloudStart(appleId, password, opts) {
    if (!appleId || !password) throw new Error('Enter your Apple ID and password');
    const tid = (opts && opts.id) || 'c' + crypto.randomBytes(4).toString('hex');
    const st = await this.configWalk(['config', 'create', tid, 'iclouddrive', 'apple_id', String(appleId), 'password', String(password), '--obscure', '--non-interactive'], true);
    this.pendingIcloud = { tid, opts };
    if (st && st.State) return { id: tid, needCode: true, state: st.State, prompt: (st.Option && st.Option.Help) || 'Enter the code shown on your Apple device' };
    return { id: tid, target: this.addTarget(tid, 'iclouddrive', opts) };
  }
  async icloudCode(tid, state, code) {
    if (!/^\d{6}$/.test(String(code).trim())) throw new Error('Enter the 6-digit code');
    await this.configWalk(['config', 'update', tid, '--continue', '--state', String(state), '--result', String(code).trim(), '--non-interactive']);
    const existing = this.targets().find((t) => t.id === tid);
    if (existing) { this.save({ targets: this.targets().map((t) => t.id === tid ? Object.assign({}, t, { needsSignIn: false }) : t) }); this.st(tid).error = ''; this.pump(); return existing; }
    const p = this.pendingIcloud && this.pendingIcloud.tid === tid ? this.pendingIcloud.opts : null;
    return this.addTarget(tid, 'iclouddrive', p);
  }
  // Apple asks again every 30 days.
  async icloudRenew(tid, password) {
    const t = this.target(tid);
    const args = ['config', 'update', tid, 'cookies', '', 'trust_token', ''];
    if (password) args.push('password', String(password), '--obscure');
    args.push('--non-interactive');
    const st = await this.configWalk(args, true);
    if (st && st.State) return { id: t.id, needCode: true, state: st.State, prompt: (st.Option && st.Option.Help) || 'Enter the code shown on your Apple device' };
    this.save({ targets: this.targets().map((x) => x.id === tid ? Object.assign({}, x, { needsSignIn: false }) : x) });
    return { id: t.id, ok: true };
  }
  // rclone asks follow-up questions (which OneDrive, etc.): take the usual answer, but stop for a 2FA code.
  async configWalk(args, stopForCode) {
    let out = await this.rc(args), step = 0;
    for (;;) {
      let j = null; try { j = JSON.parse(out.slice(out.indexOf('{'))); } catch (e) { return null; }
      if (!j || !j.State) { if (j && j.Error) throw new Error(j.Error); return null; }
      if (j.Error && !/2fa|code/i.test(j.Option && j.Option.Name || '')) throw new Error(j.Error);
      const o = j.Option || {};
      if (/2fa|code/i.test(o.Name || '')) { if (stopForCode) return j; throw new Error('Apple needs a new code — sign in again'); }
      if (++step > 12) throw new Error('The cloud setup asked too many questions');
      const ans = o.Default != null && o.Default !== '' ? o.Default : (o.Examples && o.Examples[0] ? o.Examples[0].Value : '');
      const name = args[2];
      out = await this.rc(['config', 'update', name, '--continue', '--state', j.State, '--result', String(ans), '--non-interactive']);
    }
  }
  addTarget(tid, kind, opts) {
    const o = opts || {};
    const t = { id: tid, kind, name: KINDS[kind].name, folder: 'Valu Dash Recordings', on: true, what: o.what || 'events', cams: [], quality: o.quality || '720', maxGB: +o.maxGB || 20, days: +o.days || 30, bwMbps: +o.bwMbps || 0, monthGB: +o.monthGB || 0, added: Date.now() };
    this.save({ targets: this.targets().filter((x) => x.id !== tid).concat([t]) });
    this.about(tid).catch(() => {});
    return t;
  }
  setTarget(id, patch) {
    const t = this.target(id), p = patch || {}, n = Object.assign({}, t);
    if (p.name != null) n.name = String(p.name).slice(0, 40) || t.name;
    if (p.folder != null) n.folder = String(p.folder).replace(/[\\:*?"<>|]+/g, '').replace(/^\/+|\/+$/g, '').slice(0, 80) || 'Valu Dash Recordings';
    if (p.on != null) n.on = !!p.on;
    if (p.what != null) n.what = p.what === 'all' ? 'all' : 'events';
    if (Array.isArray(p.cams)) n.cams = p.cams.map(String).slice(0, 64);
    if (p.quality != null && QUALITY[p.quality]) n.quality = p.quality;
    ['maxGB', 'days', 'bwMbps', 'monthGB'].forEach((k) => { if (p[k] != null) n[k] = Math.max(0, Math.round(+p[k] * 10) / 10 || 0); });
    if (n.days < 1) n.days = 1;
    this.save({ targets: this.targets().map((x) => x.id === id ? n : x) });
    this.prune(n).catch(() => {});
    return n;
  }
  async remove(id, wipe) {
    const t = this.target(id);
    if (wipe) { try { await this.rc(['purge', t.id + ':' + t.folder]); } catch (e) { /* already gone */ } }
    try { await this.rc(['config', 'delete', t.id]); } catch (e) { /* ignore */ }
    this.queue = this.queue.filter((q) => q.tid !== id); this.writeJson('queue.json', this.queue);
    try { fs.rmSync(path.join(this.dir, 'index-' + id + '.json'), { force: true }); } catch (e) { /* ignore */ }
    this.save({ targets: this.targets().filter((x) => x.id !== id) });
  }
  async about(id) {
    const t = this.target(id);
    try {
      const j = JSON.parse(await this.rc(['about', t.id + ':', '--json']));
      const s = this.st(id); s.space = { total: j.total || 0, used: j.used || 0, free: j.free != null ? j.free : (j.total && j.used != null ? j.total - j.used : null) };
      return s.space;
    } catch (e) { if (/trust|cookie|auth|401|403/i.test(e.message)) this.flagSignIn(t, e.message); throw e; }
  }
  async test(id) {
    const t = this.target(id), tmp = path.join(this.dir, 'test.txt');
    fs.writeFileSync(tmp, 'Valu Dash cloud test ' + new Date().toISOString());
    await this.rc(['copyto', tmp, t.id + ':' + t.folder + '/.valu-dash-test.txt']);
    await this.rc(['deletefile', t.id + ':' + t.folder + '/.valu-dash-test.txt']).catch(() => {});
    fs.rmSync(tmp, { force: true });
    let space = null; try { space = await this.about(id); } catch (e) { /* not every cloud says */ }
    this.st(id).error = '';
    return { ok: true, space };
  }
  // 0.7.215: browse the cloud's folders to pick where copies go
  async folders(id, p) {
    const t = this.target(id); if (!t) throw new Error('No such cloud');
    p = String(p || '').replace(/^\/+|\/+$/g, '');
    if (/(^|\/)\.\.(\/|$)/.test(p)) throw new Error('Bad folder');
    const out = await this.rc(['lsjson', t.id + ':' + p, '--dirs-only', '--max-depth', '1']);
    let L = []; try { L = JSON.parse(out || '[]'); } catch (e) { L = []; }
    return { path: p, folders: L.filter((x) => x && x.IsDir && !/^\./.test(x.Name)).map((x) => x.Name).sort((a, b) => a.localeCompare(b)).slice(0, 500) };
  }
  async mkdir(id, p) {
    const t = this.target(id); if (!t) throw new Error('No such cloud');
    p = String(p || '').replace(/^\/+|\/+$/g, '');
    if (!p || /(^|\/)\.\.(\/|$)/.test(p) || /[\\:*?"<>|]/.test(p)) throw new Error('Pick a simple folder name');
    await this.rc(['mkdir', t.id + ':' + p]); return { ok: true, path: p };
  }
  flagSignIn(t, msg) {
    this.st(t.id).error = t.kind === 'iclouddrive' ? 'Apple asks you to sign in again every 30 days' : 'Sign in again: ' + msg;
    if (!t.needsSignIn) this.save({ targets: this.targets().map((x) => x.id === t.id ? Object.assign({}, x, { needsSignIn: true }) : x) });
  }

  // ---------- what to send ----------
  hasEvent(camId, t, len) {
    const evs = this.ai ? this.ai.readDay(ymd(t)).concat(ymd(t) !== ymd(t + len * 1e3) ? this.ai.readDay(ymd(t + len * 1e3)) : []) : [];
    return evs.some((e) => e.cam === camId && e.t >= t - 5e3 && e.t <= t + len * 1e3 + 5e3);
  }
  onFiled(f) {
    const list = this.targets().filter((t) => t.on && !t.needsSignIn && (!t.cams.length || t.cams.includes(f.cam)));
    if (!list.length) return;
    list.forEach((t) => {
      if (t.what === 'events' && !f.event && !this.hasEvent(f.cam, f.t, SEG)) return;
      this.queue.push({ tid: t.id, file: f.file, rel: f.rel, cam: f.cam, t: f.t });
    });
    // never let the waiting list run away if the internet can't keep up — oldest waiting pieces are dropped
    const MAX = 3000;
    if (this.queue.length > MAX) { const drop = this.queue.splice(0, this.queue.length - MAX); drop.forEach((q) => { this.st(q.tid).skipped++; this.st(q.tid).behind = true; }); }
    this.writeJson('queue.json', this.queue);
    this.pump();
  }
  async pump() {
    if (this.working || !this.queue.length) return;
    this.working = true;
    try {
      while (this.queue.length) {
        const q = this.queue[0], t = this.targets().find((x) => x.id === q.tid);
        if (!t || !t.on || t.needsSignIn) { this.queue.shift(); continue; }
        const s = this.st(t.id);
        const ix = this.index(t.id), m = month(Date.now());
        if (t.monthGB > 0 && ((ix.months || {})[m] || 0) >= t.monthGB * 1e9) { this.queue.shift(); s.skipped++; continue; }
        if (s.waitUntil && s.waitUntil > Date.now()) { this.queue.push(this.queue.shift()); if (this.queue.every((x) => (this.st(x.tid).waitUntil || 0) > Date.now())) break; continue; }
        if (!fs.existsSync(q.file)) { this.queue.shift(); s.skipped++; continue; }
        // never fill the account: keep a safety margin free (2 GB or 5%), making room from our own oldest copies first
        if (!s.spaceAt || Date.now() - s.spaceAt > 30 * 60e3) { s.spaceAt = Date.now(); await this.about(t.id).catch(() => {}); }
        const need = (fs.statSync(q.file).size || 0) * (t.quality === 'same' ? 1 : 0.6);
        if (s.space && s.space.free != null && s.space.total) {
          const reserve = Math.max(2e9, s.space.total * 0.05);
          if (s.space.free - need < reserve) {
            const freed = await this.makeRoom(t, need + reserve - s.space.free).catch(() => 0);
            s.space.free += freed;
            if (s.space.free - need < reserve) { s.full = true; s.error = t.name + ' is almost full — Valu Dash stopped adding copies so it doesn’t fill up. Lower “Keep for” or “Keep up to”, or free some space.'; this.queue.shift(); s.skipped++; this.emit('update'); continue; }
          }
          s.full = false;
        }
        s.busy = true; this.emit('update');
        try {
          const size = await this.send(t, q);
          const ix2 = this.index(t.id);
          ix2.files.push({ p: this.remotePath(t, q), size, t: q.t, cam: q.cam });
          ix2.files.sort((a, b) => a.t - b.t);
          ix2.months = ix2.months || {}; ix2.months[m] = (ix2.months[m] || 0) + size;
          this.writeJson('index-' + t.id + '.json', ix2);
          s.sent++; s.lastAt = Date.now(); s.error = ''; s.tries = 0;
          this.queue.shift();
          await this.prune(t).catch(() => {});
        } catch (e) {
          s.error = e.message; s.tries = (s.tries || 0) + 1;
          if (/trust|cookie|token|auth|401|403|invalid_grant/i.test(e.message)) { this.flagSignIn(t, e.message); this.queue.shift(); }
          else if (s.tries >= 5) { this.queue.shift(); s.skipped++; s.tries = 0; }
          else s.waitUntil = Date.now() + 60e3 * s.tries;
        }
        s.busy = false;
        this.writeJson('queue.json', this.queue);
        this.emit('update');
      }
    } finally { this.working = false; }
  }
  remotePath(t, q) { return t.folder + '/' + q.rel.split(path.sep).join('/').replace(/\.ts$/, '.mp4'); }
  // Make an .mp4 that plays in OneDrive / iCloud / Drive on any phone, smaller if you asked, then upload it.
  async send(t, q) {
    let src = q.file, tmp = '';
    const Q = QUALITY[t.quality] || QUALITY.same;
    if (q.file.endsWith('.ts') || Q.h) {
      tmp = path.join(this.dir, 'up-' + crypto.randomBytes(4).toString('hex') + '.mp4');
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', q.file];
      if (Q.h) {
        const kb = Math.round(Q.mbps * 1000 - 64);
        args.push('-vf', `scale=-2:'min(${Q.h},ih)'`, '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', kb + 'k', '-maxrate', Math.round(kb * 1.5) + 'k', '-bufsize', kb * 2 + 'k', '-pix_fmt', 'yuv420p');
      } else args.push('-c:v', 'copy');
      args.push('-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', tmp);
      try { await run(FFMPEG, args, { timeout: 900e3 }); }
      catch (e) { // some cameras have no sound track or odd audio — try without it
        const i = args.indexOf('-c:a'); args.splice(i, 4, '-an'); await run(FFMPEG, args, { timeout: 900e3 });
      }
      src = tmp;
    }
    try {
      const size = fs.statSync(src).size;
      const a = ['copyto', src, t.id + ':' + this.remotePath(t, q), '--retries', '3', '--low-level-retries', '5'];
      if (t.bwMbps > 0) a.push('--bwlimit', (t.bwMbps / 8).toFixed(2) + 'M');
      await this.rc(a);
      return size;
    } finally { if (tmp) fs.rmSync(tmp, { force: true }); }
  }
  // Free up `bytes` by removing our own oldest copies (never anything else in the account). Returns bytes freed.
  async makeRoom(t, bytes) {
    const ix = this.index(t.id); let freed = 0;
    while (freed < bytes && ix.files.length > 1) {
      const f = ix.files.shift();
      try { await this.rc(['deletefile', t.id + ':' + f.p]); } catch (e) { if (!/not found|doesn't exist|404/i.test(e.message)) { ix.files.unshift(f); break; } }
      freed += f.size;
    }
    this.writeJson('index-' + t.id + '.json', ix);
    return freed;
  }
  // Loop recording in the cloud: drop what's past keep-days, then the oldest until under the size limit.
  async prune(t) {
    if (this.pruning) return; this.pruning = true;
    try {
      const ix = this.index(t.id), cutoff = Date.now() - t.days * 864e5, gone = [];
      let total = ix.files.reduce((a, f) => a + f.size, 0);
      for (const f of ix.files) {
        if (f.t < cutoff || (t.maxGB > 0 && total > t.maxGB * 1e9)) { gone.push(f); total -= f.size; } else break;
      }
      for (const f of gone) {
        try { await this.rc(['deletefile', t.id + ':' + f.p]); } catch (e) { if (!/not found|doesn't exist|404/i.test(e.message)) throw e; }
        ix.files.splice(ix.files.indexOf(f), 1);
      }
      if (gone.length) {
        const keepM = new Set([month(Date.now()), month(Date.now() - 40 * 864e5)]);
        Object.keys(ix.months || {}).forEach((k) => { if (!keepM.has(k)) delete ix.months[k]; });
        this.writeJson('index-' + t.id + '.json', ix);
        await this.rc(['rmdirs', t.id + ':' + t.folder, '--leave-root']).catch(() => {});
        this.emit('update');
      }
    } finally { this.pruning = false; }
  }

  // ---------- speed test + plans ----------
  async speedTest() {
    const UP = 'https://speed.cloudflare.com/__up', DOWN = 'https://speed.cloudflare.com/__down?bytes=';
    const timed = async (fn) => { const a = Date.now(); const n = await fn(); return { n, s: (Date.now() - a) / 1000 }; };
    // warm up, then 4 parallel uploads of 6 MB, twice; take the better run
    const blob = crypto.randomBytes(6e6);
    await fetch(UP, { method: 'POST', body: blob.subarray(0, 2e5) }).catch(() => {});
    let up = 0;
    for (let r = 0; r < 2; r++) {
      const x = await timed(async () => { await Promise.all([0, 1, 2, 3].map(() => fetch(UP, { method: 'POST', body: blob, headers: { 'content-type': 'application/octet-stream' } }).then((res) => res.arrayBuffer()))); return 4 * blob.length; });
      up = Math.max(up, x.n * 8 / x.s / 1e6);
    }
    let down = 0;
    try { const x = await timed(async () => { const rs = await Promise.all([0, 1, 2, 3].map(() => fetch(DOWN + 25e6).then((res) => res.arrayBuffer()))); return rs.reduce((a, b) => a + b.byteLength, 0); }); down = x.n * 8 / x.s / 1e6; } catch (e) { /* download optional */ }
    const speed = { up: +up.toFixed(1), down: +down.toFixed(1), at: Date.now() };
    this.save({ speed });
    return Object.assign({ speed }, this.plans(speed));
  }
  // How much each camera really records (last day of footage) and how often something happens.
  camRates() {
    const files = this.cams.listFiles(), since = Date.now() - 864e5, dir = this.cams.recDir(), per = {};
    files.forEach((f) => {
      if (f.t < since || !/\.ts$/.test(f.path)) return;
      const cn = path.relative(dir, f.path).split(path.sep)[0];
      (per[cn] = per[cn] || { bytes: 0, n: 0, ts: [] }).bytes += f.size; per[cn].n++; per[cn].ts.push(f.t);
    });
    const evs = this.ai ? this.ai.readDay(ymd(Date.now())).concat(this.ai.readDay(ymd(since))) : [];
    return this.cams.all().filter((c) => c.record).map((c) => {
      const p = per[safeName(c.name)];
      const mbps = p && p.n ? p.bytes * 8 / (p.n * SEG) / 1e6 : 2.0;
      let share = 0.15;
      if (p && p.n >= 12) { const mine = evs.filter((e) => e.cam === c.id).map((e) => e.t); share = p.ts.filter((t) => mine.some((e) => e >= t && e <= t + SEG * 1e3)).length / p.n; }
      return { id: c.id, name: c.name, mbps: +mbps.toFixed(2), eventShare: +Math.min(1, Math.max(0.02, share)).toFixed(2), measured: !!(p && p.n) };
    });
  }
  plans(speed) {
    const sp = speed || this.cfg.speed, cams = this.camRates(), out = [];
    ['all', 'events'].forEach((what) => QORDER.forEach((q) => {
      const mbps = cams.reduce((a, c) => a + Math.min(c.mbps, QUALITY[q].mbps || c.mbps) * (what === 'all' ? 1 : c.eventShare), 0);
      const dayGB = mbps * 86400 / 8 / 1000, share = sp && sp.up ? mbps / sp.up : null;
      out.push({ what, quality: q, label: (what === 'all' ? 'Everything, all day' : 'Only when something happens') + ' · ' + QUALITY[q].label,
        mbps: +mbps.toFixed(2), dayGB: +dayGB.toFixed(1), monthGB: Math.round(dayGB * 30), share: share == null ? null : +share.toFixed(2),
        verdict: (share == null ? 'Run the speed test' : share <= 0.4 ? 'Fits easily' : share <= 0.7 ? 'Fits, but uses a lot of your upload' : share <= 1 ? 'Too tight — will slow your internet' : 'Too much for your internet') + (share != null && share <= 1 && dayGB * 30 > 700 ? ' · watch your monthly data limit' : '') });
    }));
    const ok = out.filter((p) => p.share != null && p.share <= 0.4);
    const order = ['all:same', 'all:1080', 'all:720', 'events:same', 'all:480', 'events:1080', 'events:720', 'events:480'];
    const best = order.map((k) => ok.find((p) => p.what + ':' + p.quality === k)).find(Boolean) || null;
    return { cams, plans: out, best: best ? { what: best.what, quality: best.quality } : { what: 'events', quality: '480' } };
  }
}
module.exports = Cloud;
