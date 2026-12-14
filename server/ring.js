'use strict';
// Ring cameras and doorbells, using ring-client-api (the library behind the Homebridge Ring plugin).
// Valu Dash owns the Ring session (Ring rotates its tokens, so only one program may hold them) and
// feeds live video into the bundled camera engine (go2rtc), the same way ring-mqtt does.
const EventEmitter = require('events');
// Show the Ring library's own messages (ffmpeg and live-call errors) in the hub log.
if (!process.env.DEBUG) process.env.DEBUG = 'ring';

let lib = null;
async function load() {
  if (!lib) lib = await import('ring-client-api').then((m) => m, () => null);
  if (!lib) throw new Error('ring-client-api is not installed');
  return lib;
}
async function loadRest() {
  return import('ring-client-api/rest-client').then((m) => m.RingRestClient);
}

class RingService extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.accts = new Map();     // account id -> { api, all: [RingCamera], subs: [], error }
    this.status = { mode: 'off' };
    this.pending = null;        // { rc: RingRestClient, email } waiting for a 2-step code
    this.events = [];           // recent motion / ding events
    this.lastDing = {};         // camera id -> when its last press was reported (push or history)
    this.watchPushErrors();
  }

  // 0.7.224: Ring's push messages couldn't be read ("Public key is not valid for specified curve", dozens a minute): the
  // push sign-up saved inside the Ring token had gone bad, so doorbell presses only arrived through the 15-second backup.
  // When that error shows up, drop the saved push sign-up and reconnect — Ring then gets a fresh one. The Ring sign-in stays.
  // At most once every 6 hours; the same error stack is printed only once a minute.
  watchPushErrors() {
    if (RingService._hooked) return; RingService._hooked = true;
    const orig = console.error.bind(console), self = this; let lastPrint = 0;
    const bad = (a) => a && (a.code === 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY' || /ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY|Public key is not valid for specified curve/.test(String(a && (a.stack || a.message) || a)));
    console.error = function () {
      const args = Array.prototype.slice.call(arguments);
      if (args.some(bad)) { self.pushBroken(); if (Date.now() - lastPrint < 60e3) return; lastPrint = Date.now(); }
      return orig.apply(null, args);
    };
  }
  pushBroken() {
    if (Date.now() - (this._pushReset || 0) < 6 * 3600e3) return;
    this._pushReset = Date.now(); this._pushOk = false;
    console.log('[ring] push messages from Ring can’t be read — signing up for them again (the Ring sign-in stays)');
    setTimeout(() => {
      this.saved().forEach((a) => {
        const t = RingService.withoutPush(a.token); if (t === a.token || !this.accts.get(a.id)) return;
        this.saveAcct(a.id, { token: t });
        this.connect(a.id, t).then(() => this.refreshStatus(), (e) => { console.log('[ring] reconnect failed:', e.message || e); });
      });
    }, 1000);
  }
  // A Ring token is base64 JSON { rt, hid, pnc }; pnc is the push sign-up.
  static withoutPush(token) {
    try { const j = JSON.parse(Buffer.from(String(token || ''), 'base64').toString('utf8')); if (!j || typeof j !== 'object' || !j.pnc) return token; delete j.pnc; return Buffer.from(JSON.stringify(j)).toString('base64'); } catch (e) { return token; }
  }

  // Saved accounts: [{ id, email, token, pick }]. pick is 'all', a list of Ring camera ids, or null (not chosen yet).
  saved() {
    const c = this.store.config; let a = Array.isArray(c.ringAccounts) ? c.ringAccounts.slice() : [];
    if (!a.length && c.ringToken) { a = [{ id: 'main', email: '', token: c.ringToken, pick: 'all' }]; this.store.saveConfig({ ringAccounts: a }); }   // from before several accounts were possible
    return a;
  }
  saveAcct(id, patch) { const a = this.saved().map((x) => (x.id === id ? Object.assign({}, x, patch) : x)); this.store.saveConfig({ ringAccounts: a, ringToken: (a[0] && a[0].token) || null }); }
  // Every camera being watched, across all accounts (a camera shared into two accounts appears once).
  get cameras() {
    const out = [], seen = new Set();
    this.saved().forEach((s) => { const A = this.accts.get(s.id); if (!A || !s.pick) return;
      A.all.forEach((c) => { if (seen.has(c.id) || (s.pick !== 'all' && s.pick.map(String).indexOf(String(c.id)) < 0)) return; seen.add(c.id); out.push(c); }); });
    return out;
  }
  set cameras(v) { /* kept for old callers */ }
  get api() { const f = this.accts.values().next().value; return f ? f.api : null; }

  setStatus(mode, message) { this.status = { mode, message: message || '', accounts: this.accountsInfo() }; this.emit('update'); }
  refreshStatus() {
    const s = this.saved(); if (!s.length) return this.setStatus('off', '');
    const n = this.cameras.length, errs = s.filter((x) => this.accts.get(x.id) && this.accts.get(x.id).error), live = s.filter((x) => this.accts.get(x.id) && this.accts.get(x.id).api);
    if (!live.length && errs.length) return this.setStatus('error', this.accts.get(errs[0].id).error);
    this.setStatus('live', `${n} Ring camera${n === 1 ? '' : 's'}` + (s.length > 1 ? ` · ${s.length} accounts` : ''));
  }
  accountsInfo() {
    return this.saved().map((s) => { const A = this.accts.get(s.id) || { all: [] };
      return { id: s.id, email: s.email || '', error: A.error || '', needsPick: !s.pick, all: s.pick === 'all',
        cameras: A.all.map((c) => ({ ringId: String(c.id), name: c.name, doorbell: !!c.isDoorbot, picked: s.pick === 'all' || (Array.isArray(s.pick) && s.pick.map(String).indexOf(String(c.id)) >= 0) })) }; });
  }

  async start() {
    for (const s of this.saved()) { try { await this.connect(s.id, s.token); } catch (e) { this.accts.set(s.id, { api: null, all: [], subs: [], error: String(e.message || e) }); } }
    this.refreshStatus();
  }

  // After the password (and code) are accepted: remember the account, load its cameras, and ask which to watch.
  async adopt(email, refreshToken) {
    const list = this.saved(); let acct = list.find((x) => x.email && email && x.email.toLowerCase() === email.toLowerCase()) || (list.length === 1 && !list[0].email && !this.accts.get(list[0].id) ? list[0] : null);
    if (acct) this.saveAcct(acct.id, { token: refreshToken, email: email || acct.email });
    else { acct = { id: 'r' + Date.now().toString(36), email, token: refreshToken, pick: null }; this.store.saveConfig({ ringAccounts: list.concat([acct]) }); }
    await this.connect(acct.id, refreshToken); this.refreshStatus();
    return { ok: true, account: acct.id, accounts: this.accountsInfo() };
  }

  // Step 1: email + password. Returns { needCode, prompt } or { ok, account, accounts }.
  async signIn(email, password) {
    const RingRestClient = await loadRest();
    const rc = new RingRestClient({ email, password, controlCenterDisplayName: 'Valu Dash' });
    try { const auth = await rc.getCurrentAuth(); return await this.adopt(email, auth.refresh_token); }
    catch (e) {
      if (rc.promptFor2fa) { this.pending = { rc, email }; return { needCode: true, prompt: rc.promptFor2fa }; }
      throw new Error(String(e.message || e).replace(/See https:\S+/, '').trim());
    }
  }

  // A second, separate Ring session for the video engine (its own token, so the two never clash).
  async videoSignIn(email, password, code) {
    const RingRestClient = await loadRest();
    if (code && this.videoPending) {
      try { const a = await this.videoPending.getAuth(String(code).trim()); this.videoPending = null; return { token: a.refresh_token }; }
      catch (e) { throw new Error(this.videoPending && this.videoPending.promptFor2fa ? 'That code didn’t work — ' + this.videoPending.promptFor2fa : String(e.message || e)); }
    }
    const rc = new RingRestClient({ email, password, controlCenterDisplayName: 'Valu Dash Video' });
    try { const a = await rc.getCurrentAuth(); return { token: a.refresh_token }; }
    catch (e) { if (rc.promptFor2fa) { this.videoPending = rc; return { needCode: true, prompt: rc.promptFor2fa }; } throw new Error(String(e.message || e).replace(/See https:\S+/, '').trim()); }
  }

  // Step 2: the code Ring texted / emailed / your authenticator shows.
  async verify(code) {
    if (!this.pending) throw new Error('Start the Ring sign-in again');
    try {
      const auth = await this.pending.rc.getAuth(String(code || '').trim()), email = this.pending.email;
      this.pending = null;
      return await this.adopt(email, auth.refresh_token);
    } catch (e) {
      throw new Error(this.pending && this.pending.rc.promptFor2fa ? this.pending.rc.promptFor2fa : String(e.message || e));
    }
  }

  // Which of an account's cameras to watch: 'all' or a list of Ring camera ids.
  setPick(id, pick) {
    if (!this.saved().some((x) => x.id === id)) throw new Error('That Ring account isn’t signed in');
    this.saveAcct(id, { pick: pick === 'all' ? 'all' : (Array.isArray(pick) ? pick.map(String) : []) });
    this.refreshStatus(); return { ok: true, accounts: this.accountsInfo() };
  }

  async connect(id, refreshToken) {
    const { RingApi } = await load();
    this.stopAcct(id);
    const api = new RingApi({ refreshToken, controlCenterDisplayName: 'Valu Dash', ffmpegPath: process.env.FFMPEG || 'ffmpeg', cameraStatusPollingSeconds: 30 });
    const A = { api, all: [], subs: [], error: '' }; this.accts.set(id, A);
    // Ring hands out a new token from time to time; keep the newest one.
    A.subs.push(api.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => { this.saveAcct(id, { token: newRefreshToken }); }));
    A.all = await api.getCameras();
    this.saveAcct(id, { token: api.restClient.refreshToken || refreshToken });
    A.all.forEach((cam) => {
      const watched = () => this.cameras.indexOf(cam) >= 0;
      A.subs.push(cam.onDoorbellPressed.subscribe(() => { this.pushSeen(); if (watched()) { this.lastDing[cam.id] = Date.now(); console.log('[ring] doorbell pressed (push):', cam.name); this.event(cam, 'ding'); } }));
      A.subs.push(cam.onMotionStarted.subscribe(() => { this.pushSeen(); if (watched()) this.event(cam, 'motion'); }));
      // Ring's own smart alerts (Ring Protect): person and package
      if (cam.onNewNotification) A.subs.push(cam.onNewNotification.subscribe((n) => {
        if (!watched()) return;
        const d = (n && n.data && n.data.event && n.data.event.ding) || (n && n.ding) || {}, e2 = (n && n.data && n.data.event && n.data.event.eventito) || {};
        const t = [d.detection_type, d.subtype, e2.type, n && n.subtype, n && n.android_config && n.android_config.body].map((x) => String(x || '')).join(' ').toLowerCase();
        if (/package/.test(t)) this.event(cam, 'package'); else if (/human|person|loiter/.test(t)) this.event(cam, 'person');
      }));
      A.subs.push(cam.onData.subscribe(() => this.emit('update')));
      // 0.7.218: backup for doorbell presses — Ring's push messages sometimes never reach the hub (no event all day while the
      // Ring app rang). Every 15 s look at the doorbell's own event history; a new press there that push didn't report
      // becomes a normal doorbell event (≈15–20 s late instead of never).
      if (cam.isDoorbot) {
        const seen = new Set(); let primed = false, busy = false;
        const iv = setInterval(async () => {
          if (busy || !watched()) return; busy = true;
          try {
            const r = await cam.getEvents({ limit: 10 });
            ((r && r.events) || []).forEach((ev) => {
              if (!ev || ev.kind !== 'ding') return;
              const k = String(ev.ding_id_str || ev.ding_id); if (seen.has(k)) return; seen.add(k);
              const t = Date.parse(ev.created_at) || 0;
              if (!primed || Date.now() - t > 180e3) return;                      // old presses from before the hub started
              if (Date.now() - (this.lastDing[cam.id] || 0) < 120e3) return;      // push already reported it
              this.lastDing[cam.id] = Date.now();
              console.log('[ring] doorbell pressed (found in Ring history — the push message never came):', cam.name);
              this.event(cam, 'ding');
            });
            primed = true;
          } catch (e) { /* Ring busy — next round */ }
          busy = false;
        }, 15e3);
        A.subs.push({ unsubscribe: () => clearInterval(iv) });
      }
    });
  }

  event(cam, kind) {
    const e = { id: Date.now() + '-' + cam.id, cam: 'ring:' + cam.id, name: cam.name, kind, t: Date.now() };
    this.events.unshift(e); this.events.length = Math.min(this.events.length, 50);
    this.emit('event', e); this.emit('update');
  }

  // Sign one account out, or all of them when no id is given.
  disconnect(id) {
    const keep = id ? this.saved().filter((x) => x.id !== id) : [];
    (id ? [id] : Array.from(this.accts.keys())).forEach((k) => { this.stopAcct(k); this.accts.delete(k); });
    this.store.saveConfig({ ringAccounts: keep, ringToken: (keep[0] && keep[0].token) || null });
    if (keep.length) this.refreshStatus(); else this.setStatus('off', 'Signed out of Ring');
  }

  pushSeen() { if (!this._pushOk) { this._pushOk = true; console.log('[ring] push messages from Ring are arriving'); } }
  stopAcct(id) {
    const A = this.accts.get(id); if (!A) return;
    A.subs.forEach((s) => { try { s.unsubscribe(); } catch (e) { /* ignore */ } }); A.subs = [];
    if (A.api) { try { A.api.disconnect(); } catch (e) { /* ignore */ } } A.api = null;
  }
  stop() { Array.from(this.accts.keys()).forEach((k) => this.stopAcct(k)); }

  cam(id) { return this.cameras.find((c) => 'ring:' + c.id === id); }

  // What the panel needs to know about each Ring camera.
  list() {
    return this.cameras.map((c) => {
      const last = this.events.find((e) => e.cam === 'ring:' + c.id);
      return {
        id: 'ring:' + c.id, ringId: c.id, deviceId: c.data && c.data.device_id, name: c.name, brand: 'ring',
        doorbell: !!c.isDoorbot, battery: c.hasBattery, batteryLevel: c.batteryLevel,
        wired: !c.hasBattery || !c.operatingOnBattery, light: !!c.hasLight, siren: !!c.hasSiren,
        online: !c.isOffline, lastEvent: last ? { kind: last.kind, t: last.t } : null
      };
    });
  }

  // Ring refuses snapshots asked for too often (battery cameras most of all). Keep the last good picture,
  // ask Ring at most every 20 s per camera, and fall back to the last picture when Ring says no.
  async snapshot(id) {
    const c = this.cam(id); if (!c) throw new Error('Unknown camera');
    this.snaps = this.snaps || new Map();
    const old = this.snaps.get(id);
    if (old && (Date.now() - old.t < 20000 || old.pending)) return old.pending && !old.buf ? old.pending : old.buf;
    const job = c.getSnapshot().then((buf) => { this.snaps.set(id, { t: Date.now(), buf }); return buf; },
      (e) => { const o = this.snaps.get(id); if (o && o.buf) { o.t = Date.now(); o.pending = null; return o.buf; } this.snaps.delete(id); throw e; });
    this.snaps.set(id, Object.assign({}, old || {}, { pending: job, t: old ? old.t : 0 }));
    const out = await job; const cur = this.snaps.get(id); if (cur) cur.pending = null; return out;
  }

  async setLight(id, on) { const c = this.cam(id); if (!c) throw new Error('Unknown camera'); await c.setLight(!!on); }
  async setSiren(id, on) { const c = this.cam(id); if (!c) throw new Error('Unknown camera'); await c.setSiren(!!on); }

  // Live video: Ring -> ffmpeg -> RTSP publish into go2rtc (rtspUrl). Returns a session with stop().
  async stream(id, rtspUrl) {
    const c = this.cam(id); if (!c) throw new Error('Unknown camera');
    // Re-encode lightly: Ring's raw video has uneven timing and rare keyframes, which makes browsers freeze on
    // the first frame. Steady keyframes every second; audio goes out as both AAC and Opus so every player has sound.
    return c.streamVideo({
      video: ['-map', '0:v:0', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-r', '15', '-g', '15', '-bf', '0', '-crf', '24', '-maxrate', '3M', '-bufsize', '6M'],
      // two copies of the sound: AAC for Safari's MSE player, Opus for WebRTC (browsers can't play AAC over WebRTC)
      audio: ['-map', '0:a:0?', '-map', '0:a:0?', '-c:a:0', 'aac', '-b:a:0', '64k', '-c:a:1', 'libopus', '-b:a:1', '48k', '-ar', '48000', '-ac', '1'],
      output: ['-f', 'rtsp', '-rtsp_transport', 'tcp', rtspUrl]
    });
  }

  // Event clips (motion / doorbell) from Ring's cloud — needs a Ring subscription.
  async recentEvents(id, limit) {
    const c = this.cam(id); if (!c) throw new Error('Unknown camera');
    const r = await c.getEvents({ limit: limit || 10 });
    return (r && r.events) || [];
  }
  async clipUrl(id, dingId) { const c = this.cam(id); if (!c) throw new Error('Unknown camera'); return c.getRecordingUrl(dingId, { transcoded: false }); }
}

module.exports = RingService;
