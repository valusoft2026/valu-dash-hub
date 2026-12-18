'use strict';
// Notify: alerts for camera moments (doorbell, person, package, vehicle, animal, motion) and doors
// (garage opened, garage left open, door opened/unlocked). Rules decide what alerts, when, and for whom.
// Each alert lands in the dashboard bell and goes out as a push to every signed-up device:
// web push (Mac/PC browsers, iPhone home-screen web app) and Apple push (the native iPhone app).
// Tapping an alert opens the live view, the recorded moment, or the device's settings.
const crypto = require('crypto');
const http2 = require('http2');
const EventEmitter = require('events');

const GROUPS = {
  doorbell: 'Doorbell pressed', person: 'Person', package: 'Package', vehicle: 'Vehicle', animal: 'Animal', motion: 'Motion',
  garage: 'Garage opened', leftopen: 'Garage left open', door: 'Door opened or unlocked',
  calendar: 'Calendar events', reminder: 'Reminders'
};
const CAMG = /^(doorbell|person|package|vehicle|animal|motion)$/;
const DEFAULT_RULES = (alexa) => [
  { id: 'r-door', name: 'Doorbell', on: true, groups: ['doorbell'], open: 'live', alexa: !!alexa.doorbell },
  { id: 'r-pkg', name: 'Package dropped off', on: true, groups: ['package'], open: 'rec', alexa: !!alexa.package },
  { id: 'r-night', name: 'Someone outside at night', on: true, groups: ['person'], from: '22:00', to: '06:00', open: 'rec', alexa: !!alexa.person },
  { id: 'r-person', name: 'Person seen (daytime)', on: false, groups: ['person'], from: '06:00', to: '22:00', open: 'rec' },
  { id: 'r-garage', name: 'Garage left open', on: true, groups: ['leftopen'], mins: 15, open: 'settings' },
  { id: 'r-cal', name: 'Calendar events', on: true, groups: ['calendar'], mins: 15, open: 'cal' },
  { id: 'r-rem', name: 'Reminders', on: true, groups: ['reminder'], open: 'cal' }
];
const hhmm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : null; };
const b64u = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

class Notify extends EventEmitter {
  // opts: store, users(), canSee(username, camOrDeviceId), devices(), cams(), alexaPhone(text), legacyAlexa()
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.last = {};          // rule:cam -> time (cooldown)
    this.prev = {};          // device id -> open?
    this.openSince = {};     // garage id -> time it opened
    this.leftSent = {};      // garage id -> already alerted for this opening
    this.wp = null;
    try { this.wp = require('web-push'); } catch (e) { console.log('[notify] web push unavailable:', e.message); }
    this.vapid();
    setInterval(() => this.checkLeftOpen(), 30e3);
    this.sentCal = {};
    setInterval(() => this.checkCalendar().catch(() => {}), 30e3);
  }
  get cfg() { return this.store.config.notify || {}; }
  save(patch) { this.store.saveConfig({ notify: Object.assign({}, this.cfg, patch) }); }
  rules() {
    if (!this.cfg.rules) this.save({ rules: DEFAULT_RULES(this.legacyAlexa ? this.legacyAlexa() : {}), calAdded: true });
    else if (!this.cfg.calAdded) this.save({ rules: this.cfg.rules.concat(DEFAULT_RULES({}).filter((r) => r.id === 'r-cal' || r.id === 'r-rem')), calAdded: true });
    return this.cfg.rules.map((r) => Object.assign({ cams: [], days: [], who: [], from: '', to: '', cooldown: 2, mins: 15, open: 'rec', alexa: false, on: true, groups: [] }, r));
  }
  history() { return this.cfg.history || []; }

  // ---------- web push keys ----------
  vapid() {
    if (!this.wp) return null;
    let v = this.cfg.vapid;
    if (!v || !v.publicKey) { v = this.wp.generateVAPIDKeys(); this.save({ vapid: v }); }
    if (!this.cfg.picKey) this.save({ picKey: crypto.randomBytes(24).toString('hex') });
    try { this.wp.setVapidDetails('mailto:alerts@valu-dash.local', v.publicKey, v.privateKey); } catch (e) { console.log('[notify] vapid', e.message); }
    return v.publicKey;
  }
  picSig(id) { return crypto.createHmac('sha256', this.cfg.picKey || 'x').update(String(id)).digest('hex').slice(0, 32); }
  picOk(id, k) { const a = Buffer.from(this.picSig(id)), b = Buffer.from(String(k || '')); return a.length === b.length && crypto.timingSafeEqual(a, b); }

  // ---------- rules ----------
  saveRule(r) {
    const groups = (Array.isArray(r.groups) ? r.groups : []).filter((g) => GROUPS[g]);
    if (!groups.length) throw new Error('Pick at least one thing to alert on');
    const clean = {
      id: /^[\w-]{2,40}$/.test(r.id || '') ? r.id : 'r-' + crypto.randomBytes(4).toString('hex'),
      name: String(r.name || '').trim().slice(0, 60) || groups.map((g) => GROUPS[g]).join(', '),
      on: r.on !== false, groups,
      cams: (Array.isArray(r.cams) ? r.cams : []).map(String).slice(0, 100),
      from: hhmm(r.from) != null ? r.from : '', to: hhmm(r.to) != null ? r.to : '',
      days: (Array.isArray(r.days) ? r.days : []).map(Number).filter((d) => d >= 0 && d <= 6),
      cooldown: Math.max(0, Math.min(240, +r.cooldown || 2)),
      mins: Math.max(1, Math.min(720, +r.mins || 15)),
      open: /^(live|rec|settings|cal)$/.test(r.open) ? r.open : 'rec',
      who: (Array.isArray(r.who) ? r.who : []).map(String).slice(0, 50),
      alexa: !!r.alexa
    };
    const list = this.rules().filter((x) => x.id !== clean.id).concat([clean]);
    const order = this.rules().map((x) => x.id);
    list.sort((a, b) => (order.indexOf(a.id) + 1 || 1e9) - (order.indexOf(b.id) + 1 || 1e9));
    this.save({ rules: list }); return clean;
  }
  removeRule(id) { this.save({ rules: this.rules().filter((r) => r.id !== id) }); }
  timeOk(r, t) {
    const d = new Date(t), m = d.getHours() * 60 + d.getMinutes();
    if (r.days && r.days.length && r.days.indexOf(d.getDay()) < 0) return false;
    const f = hhmm(r.from), to = hhmm(r.to);
    if (f == null || to == null || f === to) return true;
    return f < to ? m >= f && m < to : m >= f || m < to;   // overnight windows like 22:00–06:00
  }

  // ---------- inputs ----------
  // A camera moment from the AI or Ring (ev: { id, cam, camName, group, t, pic })
  onCamera(ev) { try { if (ev && CAMG.test(ev.group)) this.fire(ev.group, { cam: ev.cam, name: ev.camName, t: ev.t || Date.now(), evId: ev.pic ? ev.id : null }); } catch (e) { console.log('[notify]', e.message); } }
  // Device states after every change: spot garages and doors opening
  onDevices(list) { try { this._onDevices(list); } catch (e) { console.log('[notify]', e.message); } }
  _onDevices(list) {
    const now = Date.now();
    (list || []).forEach((d) => {
      const garage = (d.type === 'lock' && d.kind === 'garage') || d.look === 'garage';
      let open = null;
      if (garage || d.type === 'lock') open = d.locked == null ? null : !d.locked;
      else if (d.type === 'sensor' && d.open != null) open = !!d.open;
      if (open == null) return;
      const was = this.prev[d.id]; this.prev[d.id] = open;
      if (garage) { if (open && !this.openSince[d.id]) this.openSince[d.id] = now; if (!open) { delete this.openSince[d.id]; delete this.leftSent[d.id]; } }
      if (was === false && open) this.fire(garage ? 'garage' : 'door', { cam: d.id, name: d.name, t: now, device: true, lock: d.type === 'lock' && !garage });
    });
  }
  checkLeftOpen() { try { this._left(); } catch (e) { console.log('[notify]', e.message); } }
  _left() {
    const now = Date.now(), devs = this.devices ? this.devices() : [];
    Object.keys(this.openSince).forEach((id) => {
      const d = devs.find((x) => x.id === id); if (!d) return;
      this.rules().filter((r) => r.on && r.groups.indexOf('leftopen') >= 0 && (!r.cams.length || r.cams.indexOf(id) >= 0)).forEach((r) => {
        const k = r.id + ':' + id; if (this.leftSent[k] || now - this.openSince[id] < r.mins * 60e3) return;
        this.leftSent[k] = true;
        this.send(r, 'leftopen', { cam: id, name: d.name, t: now, device: true, mins: Math.round((now - this.openSince[id]) / 60e3) });
      });
    });
    Object.keys(this.leftSent).forEach((k) => { const id = k.split(':').slice(1).join(':'); if (!this.openSince[id]) delete this.leftSent[k]; });
  }
  // ---------- calendar events and reminders ----------
  // opts.events(): upcoming events [{ id, title, start, end, allDay, where }], opts.reminders(): [{ id, text, t }]
  async checkCalendar() {
    const now = Date.now(), rules = this.rules().filter((r) => r.on && (r.groups.includes('calendar') || r.groups.includes('reminder')));
    if (!rules.length) return;
    const lead = Math.max(0, ...rules.filter((r) => r.groups.includes('calendar')).map((r) => r.mins || 15)) * 60e3;
    if (rules.some((r) => r.groups.includes('calendar')) && this.events) {
      (this.events() || []).forEach((e) => {
        const at = e.allDay ? new Date(e.start).setHours(8, 0, 0, 0) : e.start;   // all-day: 8 in the morning
        rules.filter((r) => r.groups.includes('calendar')).forEach((r) => {
          const when = e.allDay ? at : at - (r.mins || 15) * 60e3, k = r.id + ':' + e.id + ':' + e.start;
          if (now < when || now - when > 10 * 60e3 || this.sentCal[k]) return;
          if (!this.timeOk(r, now)) return;
          this.sentCal[k] = now;
          const mins = Math.round((e.start - now) / 60e3), t = new Date(e.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: this.tz || undefined });
          this.send(r, 'calendar', { name: e.title, t: now, at: e.start, when: e.allDay ? 'Today' : mins <= 1 ? 'Now' : 'In ' + mins + ' min', time: e.allDay ? 'All day' : t, where: e.where || '', ev: e.id });
        });
      });
    }
    if (rules.some((r) => r.groups.includes('reminder')) && this.reminders) {
      if (!this.remAt || now - this.remAt > 4 * 60e3) { this.remAt = now; this.remList = await this.reminders().catch(() => this.remList || []); }
      (this.remList || []).forEach((m) => {
        if (!m.t || now < m.t || now - m.t > 5 * 60e3) return;
        rules.filter((r) => r.groups.includes('reminder')).forEach((r) => { const k = r.id + ':rem:' + m.id + ':' + m.t; if (this.sentCal[k]) return; this.sentCal[k] = now; this.send(r, 'reminder', { name: m.text, t: now }); });
      });
    }
    Object.keys(this.sentCal).forEach((k) => { if (now - this.sentCal[k] > 2 * 864e5) delete this.sentCal[k]; });
  }
  // Per-camera choice of which alerts it can send (Alerts → By camera). No entry = every kind.
  // The first time, cameras that look like they're inside the house start with none, so a living-room
  // camera doesn't send "package dropped off".
  camAllow() {
    if (!this.cfg.camAllowSet && this.devices) {
      const rooms = ((this.store && this.store.layout && this.store.layout.rooms) || []), roomName = (id) => ((rooms.find((r) => r.id === id) || {}).name || '');
      const out = /porch|door|yard|drive|garage|patio|deck|outdoor|outside|front|back|side|gate|lawn|pool|carport|shed|street/i, inside = /living|kitchen|bed|office|kid|nursery|\bden\b|family|dining|hall|stair|upstairs|downstairs|basement|play|bath|inside|indoor|interior|lounge|study|great room|baby/i;
      const ca = {};
      try { this.devices().filter((d) => d.type === 'camera').forEach((d) => { const t = d.name + ' ' + roomName(d.room); if (inside.test(t) && !out.test(d.name)) ca[d.id] = []; }); } catch (e) { /* devices not ready */ return this.cfg.camAllow || {}; }
      if (!this.devices().some((d) => d.type === 'camera')) return this.cfg.camAllow || {};
      this.save({ camAllow: Object.assign(ca, this.cfg.camAllow || {}), camAllowSet: true });
    }
    return this.cfg.camAllow || {};
  }
  setCamAllow(cam, groups) {
    const ca = Object.assign({}, this.camAllow());
    if (groups == null) delete ca[cam]; else ca[cam] = groups.filter((g) => CAMG.test(g));
    this.save({ camAllow: ca }); return ca;
  }
  fire(group, x) {
    if (CAMG.test(group) && x.cam) { const ca = this.camAllow()[x.cam]; if (ca && ca.indexOf(group) < 0) return; }
    this.rules().forEach((r) => {
      if (!r.on || r.groups.indexOf(group) < 0) return;
      if (r.cams.length && r.cams.indexOf(x.cam) < 0) return;
      if (!this.timeOk(r, x.t)) return;
      const k = r.id + ':' + x.cam; if (Date.now() - (this.last[k] || 0) < (r.cooldown || 0) * 60e3) return;
      this.last[k] = Date.now();
      this.send(r, group, x);
    });
  }

  // ---------- output ----------
  text(group, x) {
    const n = x.name || 'a camera';
    switch (group) {
      case 'doorbell': return ['Doorbell', 'Someone is at ' + n];
      case 'person': return ['Person seen', 'Someone at ' + n];
      case 'package': return ['Package', 'A package was seen at ' + n];
      case 'vehicle': return ['Vehicle', 'A vehicle at ' + n];
      case 'animal': return ['Animal', 'An animal at ' + n];
      case 'motion': return ['Motion', 'Motion at ' + n];
      case 'garage': return ['Garage opened', n + ' opened'];
      case 'leftopen': return ['Garage left open', n + ' has been open ' + (x.mins || 15) + ' minutes'];
      case 'door': return [x.lock ? 'Unlocked' : 'Door opened', n + (x.lock ? ' was unlocked' : ' opened')];
      case 'calendar': return [x.when + ': ' + n, x.time + (x.where ? ' · ' + x.where : '')];
      case 'reminder': return ['Reminder', n];
      case 'medicine': return ['Medicine', n];
      case 'coach': return ['Coach', n];
      case 'healthwarn': return ['Health', n];
      case 'healthreport': return ['Your daily health report', n];
      case 'foodseen': return ['Food seen', n];
      case 'seqlate': return ['Sequence', n];
    }
    return ['Alert', n];
  }
  send(r, group, x, onlyUser) {
    const [title, body] = this.text(group, x);
    const a = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), t: x.t || Date.now(), title, body, group, rule: r ? r.id : null, ruleName: r ? r.name : 'Test',
      cam: x.cam || null, device: !!x.device, evId: x.evId || null, at: x.at || null, open: x.device && r && r.open !== 'settings' ? 'settings' : (r ? r.open : 'live'), who: onlyUser ? [onlyUser] : (r && r.who) || [] };
    if (!onlyUser) { const h = [a].concat(this.history()).slice(0, 150); this.save({ history: h }); }
    this.emit('alert', a);
    if (r && r.alexa && this.alexaPhone && !onlyUser) this.alexaPhone(body).catch(() => {});
    const go = (u) => (!a.who.length || a.who.indexOf(u) >= 0) && (!a.cam || !this.canSee || this.canSee(u, a.cam));
    const url = './#/alert/' + a.id;
    const pic = a.evId ? 'api/notify/pic?id=' + a.evId + '&k=' + this.picSig(a.evId) : null;
    this.pushWeb(a, url, pic, go, onlyUser);
    this.pushApple(a, go, onlyUser);
    return a;
  }
  muted(u) { const m = (this.cfg.mute || {})[u]; return !!m && m > Date.now(); }
  setMute(u, until) { const m = Object.assign({}, this.cfg.mute || {}); if (until > Date.now()) m[u] = until; else delete m[u]; this.save({ mute: m }); }
  pushWeb(a, url, pic, go, onlyUser) {
    if (!this.wp) return;
    const subs = this.cfg.subs || [];
    subs.forEach((s) => {
      if (onlyUser ? s.user !== onlyUser : (!go(s.user) || this.muted(s.user))) return;
      const payload = JSON.stringify({ title: a.title, body: a.body, tag: a.group + ':' + (a.cam || ''), url, pic, t: a.t });
      this.wp.sendNotification(s.sub, payload, { TTL: 3600, urgency: /doorbell|person|leftopen|calendar|reminder|medicine|healthwarn/.test(a.group) ? 'high' : 'normal' }).catch((e) => {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) this.save({ subs: (this.cfg.subs || []).filter((x) => x.sub.endpoint !== s.sub.endpoint) });
        else console.log('[notify] web push', e && (e.statusCode || e.message));
      });
    });
  }
  addSub(user, sub, name) {
    if (!sub || !/^https:\/\//.test(sub.endpoint || '') || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error('That browser didn’t give a push address');
    const subs = (this.cfg.subs || []).filter((x) => x.sub.endpoint !== sub.endpoint);
    subs.push({ user, name: String(name || 'Browser').slice(0, 60), t: Date.now(), sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } } });
    this.save({ subs: subs.slice(-60) });
  }
  removeSub(endpoint) { this.save({ subs: (this.cfg.subs || []).filter((x) => x.sub.endpoint !== endpoint) }); }

  // ---------- Apple push (native iPhone app) ----------
  apnsCfg() { return this.cfg.apns || {}; }
  setApns(b) {
    const p8 = String(b.p8 || this.apnsCfg().p8 || '').trim();
    if (b.p8 && !/BEGIN PRIVATE KEY/.test(p8)) throw new Error('Paste the whole .p8 file, including the BEGIN/END lines');
    const c = { keyId: String(b.keyId || '').trim().slice(0, 20), teamId: String(b.teamId || '').trim().slice(0, 20), topic: String(b.topic || 'com.valusoft.valudash').trim(), p8 };
    if (!c.keyId || !c.teamId || !c.p8) throw new Error('Key ID, Team ID and the .p8 key are all needed');
    try { crypto.createPrivateKey(c.p8); } catch (e) { throw new Error('That .p8 key couldn’t be read'); }
    this.jwt = null; this.save({ apns: c });
  }
  addToken(user, token, env, name) {
    if (!/^[0-9a-f]{40,200}$/i.test(String(token || ''))) throw new Error('Bad device token');
    const list = (this.cfg.apnsTokens || []).filter((x) => x.token !== token);
    list.push({ user, token, env: env === 'sandbox' ? 'sandbox' : 'production', name: String(name || 'iPhone').slice(0, 60), t: Date.now() });
    this.save({ apnsTokens: list.slice(-40) });
  }
  apnsJwt() {
    const c = this.apnsCfg();
    if (this.jwt && Date.now() - this.jwt.t < 40 * 60e3) return this.jwt.v;
    const head = b64u(JSON.stringify({ alg: 'ES256', kid: c.keyId })), claims = b64u(JSON.stringify({ iss: c.teamId, iat: Math.floor(Date.now() / 1000) }));
    const sig = crypto.sign('sha256', Buffer.from(head + '.' + claims), { key: crypto.createPrivateKey(c.p8), dsaEncoding: 'ieee-p1363' });
    this.jwt = { t: Date.now(), v: head + '.' + claims + '.' + b64u(sig) }; return this.jwt.v;
  }
  pushApple(a, go, onlyUser) {
    const c = this.apnsCfg(); if (!c.p8) return;
    const toks = (this.cfg.apnsTokens || []).filter((x) => onlyUser ? x.user === onlyUser : go(x.user) && !this.muted(x.user));
    toks.forEach((tk) => {
      let jwt; try { jwt = this.apnsJwt(); } catch (e) { return console.log('[notify] apns key', e.message); }
      const host = tk.env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
      const body = JSON.stringify({ aps: { alert: { title: a.title, body: a.body }, sound: 'default', 'thread-id': a.group, 'interruption-level': /doorbell|leftopen|calendar|reminder/.test(a.group) ? 'time-sensitive' : 'active', 'mutable-content': 1 },
        alert: a.id, open: a.open, cam: a.cam, ev: a.evId, t: a.t });
      let s; try { s = http2.connect(host); } catch (e) { return; }
      s.on('error', (e) => console.log('[notify] apns', e.message));
      const rq = s.request({ ':method': 'POST', ':path': '/3/device/' + tk.token, authorization: 'bearer ' + jwt, 'apns-topic': c.topic, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json' });
      let out = '', code = 0;
      rq.on('response', (h) => { code = h[':status']; });
      rq.on('data', (d) => { out += d; });
      rq.on('end', () => {
        s.close();
        if (code === 410 || /BadDeviceToken|Unregistered/.test(out)) this.save({ apnsTokens: (this.cfg.apnsTokens || []).filter((x) => x.token !== tk.token) });
        else if (code !== 200) { console.log('[notify] apns', code, out); this.apnsErr = out || String(code); }
        else this.apnsErr = '';
      });
      rq.end(body);
    });
  }

  // ---------- what one person sees ----------
  info(user, isAdmin, see) {
    const clr = (this.cfg.cleared || {})[user] || 0;
    const hist = this.history().filter((a) => a.t > clr && (!a.who || !a.who.length || a.who.indexOf(user) >= 0) && (!a.cam || see(a.cam)));
    const seen = (this.cfg.seen || {})[user] || 0;
    return {
      groups: GROUPS, rules: this.rules(), camAllow: this.camAllow(), history: hist.slice(0, 100), unread: hist.filter((a) => a.t > seen).length, seen,
      vapid: this.wp ? this.vapid() : null, mute: (this.cfg.mute || {})[user] || 0,
      mine: (this.cfg.subs || []).filter((s) => s.user === user).map((s) => ({ name: s.name, t: s.t, endpoint: s.sub.endpoint })),
      phones: (this.cfg.apnsTokens || []).filter((s) => s.user === user).map((s) => ({ name: s.name, t: s.t })),
      apns: isAdmin ? { set: !!this.apnsCfg().p8, keyId: this.apnsCfg().keyId || '', teamId: this.apnsCfg().teamId || '', topic: this.apnsCfg().topic || 'com.valusoft.valudash', error: this.apnsErr || '' } : { set: !!this.apnsCfg().p8 }
    };
  }
  clearFor(user) { const c = Object.assign({}, this.cfg.cleared || {}); c[user] = Date.now(); this.save({ cleared: c }); this.markSeen(user); }   // clears your list only — others keep theirs
  markSeen(user) { const s = Object.assign({}, this.cfg.seen || {}); s[user] = Date.now(); this.save({ seen: s }); }
}
Notify.GROUPS = GROUPS;
module.exports = Notify;
