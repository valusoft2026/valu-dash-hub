'use strict';
// App Review demo account: a pretend house for one sign-in. Nothing here touches real devices, cameras,
// lists or settings — every request from a demo session is answered from this file (or refused).
const crypto = require('crypto');

const ROOMS = [
  { id: 'living', name: 'Living Room', x: 0, y: 0, w: 38, h: 55 },
  { id: 'kitchen', name: 'Kitchen', x: 38, y: 0, w: 30, h: 55 },
  { id: 'garage', name: 'Garage', x: 68, y: 0, w: 32, h: 55 },
  { id: 'primary', name: 'Primary Bedroom', x: 0, y: 55, w: 32, h: 45 },
  { id: 'office', name: 'Office', x: 32, y: 55, w: 20, h: 45 },
  { id: 'kids', name: 'Kids Room', x: 52, y: 55, w: 18, h: 45 },
  { id: 'outside', name: 'Outside', x: 70, y: 55, w: 30, h: 45 }
];
const L = (id, name, room, on, level, color, x) => Object.assign({ id, name, type: 'light', room, on, level, color: color || '#FFB547', rgb: true, maker: 'Demo', online: true }, x || {});
function house() {
  return {
    devices: [
      L('dl1', 'Living Room Lamp', 'living', true, 70), L('dl2', 'Ceiling Lights', 'living', false, 100, '#FFD89A', { rgb: false }), L('dl3', 'TV Backlight', 'living', true, 45, '#7C6BFF'),
      { id: 'dp1', name: 'Floor Fan', type: 'plug', as: 'fan', room: 'living', on: false, maker: 'Demo', online: true },
      { id: 'de1', name: 'Living Room Speaker', type: 'echo', room: 'living', online: true, playing: true, track: 'Morning Jazz', volume: 35 },
      { id: 'dt1', name: 'Living Room TV', type: 'tv', room: 'living', playing: true, track: 'Streaming', volume: 22, online: true },
      { id: 'dth', name: 'Hallway Thermostat', type: 'thermostat', room: 'living', temp: 70, target: 71, humidity: 44, mode: 'heat', heating: true, modes: ['heat', 'cool', 'auto', 'off'], maker: 'Demo', online: true },
      L('dl4', 'Pendant Lights', 'kitchen', true, 100, '#FFD89A', { rgb: false }), L('dl5', 'Under-cabinet Lights', 'kitchen', false, 60, '#FFE2B0', { rgb: false }),
      { id: 'dp2', name: 'Coffee Maker', type: 'plug', as: 'appliance', room: 'kitchen', on: false, maker: 'Demo', online: true },
      { id: 'de2', name: 'Kitchen Speaker', type: 'echo', room: 'kitchen', online: true, playing: false, volume: 50 },
      { id: 'dk1', name: 'Front Door Lock', type: 'lock', room: 'living', locked: true, maker: 'Demo', online: true },
      { id: 'dg1', name: 'Garage Door', type: 'lock', kind: 'garage', room: 'garage', locked: true, maker: 'Demo', online: true },
      L('dl6', 'Garage Light', 'garage', false, 100, '#F2F5FF', { rgb: false }),
      { id: 'ds1', name: 'Garage Side Door', type: 'sensor', kind: 'contact', room: 'garage', open: false, maker: 'Demo', online: true },
      L('dl7', 'Bedside Lamp', 'primary', true, 30, '#FF9F7A'), L('dl8', 'Ceiling Fan Light', 'primary', false, 80, '#FFD89A', { rgb: false }),
      { id: 'dp3', name: 'Ceiling Fan', type: 'plug', as: 'fan', room: 'primary', on: true, maker: 'Demo', online: true },
      { id: 'dt2', name: 'Bedroom TV', type: 'tv', room: 'primary', playing: false, volume: 18, online: true },
      L('dl9', 'Desk Lamp', 'office', true, 85, '#F2F5FF', { rgb: false }), L('dl10', 'Light Strip', 'office', true, 60, '#2FD3E6'),
      { id: 'dp4', name: 'Space Heater', type: 'plug', room: 'office', on: false, maker: 'Demo', online: true },
      L('dl11', 'Night Light', 'kids', true, 15, '#FFB3D1'), L('dl12', 'Ceiling Light', 'kids', false, 100, '#FFD89A', { rgb: false }),
      { id: 'dm1', name: 'Hallway Motion', type: 'sensor', kind: 'motion', room: 'kids', active: false, maker: 'Demo', online: true },
      L('dl13', 'Porch Light', 'outside', true, 100, '#FFC870', { rgb: false }), L('dl14', 'Patio String Lights', 'outside', false, 80),
      cam('dc1', 'Front Door', 'outside', 'porch', true), cam('dc2', 'Driveway', 'garage', 'drive'), cam('dc3', 'Backyard', 'outside', 'yard'), cam('dc4', 'Garage', 'garage', 'garage')
    ],
    routines: [['Good Morning', 'Weekdays · 6:30 AM'], ['Leaving Home', 'When you say “I’m leaving”'], ['Movie Night', 'When you say “movie time”'], ['Good Night', 'Daily · 10:30 PM']]
      .map((r, i) => ({ id: 'dr' + i, name: r[0], trigger: r[1] })),
    lists: [
      { id: 'ls1', name: 'Shopping', items: ['Milk', 'Eggs', 'Strawberries', 'Coffee beans', 'Paper towels'].map((t, i) => ({ id: 'li' + i, text: t, done: false })) },
      { id: 'ls2', name: 'To-do', items: ['Change air filter', 'Book dentist'].map((t, i) => ({ id: 'lt' + i, text: t, done: false })) }
    ],
    looks: [], t: Date.now()
  };
}
// Dash's answers in the demo house: lights on/off and brightness, locks and the garage, what's on, weather, the shopping list
function talk(h, said) {
  const t = String(said).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9%]+/g, ' ').trim(), D = h.devices.filter((d) => d.type !== 'camera');
  const words = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ');
  const find = () => { let best = null, sc = 0; D.forEach((d) => { const w = words(d.name), r = ROOMS.find((x) => x.id === d.room), n = w.filter((x) => t.split(' ').includes(x)).reduce((a, x) => a + (/^(lights?|lamp|door|the|tv|speaker)$/.test(x) ? 0.4 : 1), 0) + (r && t.includes(r.name.toLowerCase()) ? 0.5 : 0); if (n > sc || (n === sc && n && d.name.length < best.name.length)) { best = d; sc = n; } }); return sc >= 1 ? best : null; };
  const lights = () => D.filter((d) => d.type === 'light' && d.on);
  if (/\bweather|temperature outside|rain|forecast\b/.test(t)) return 'It’s 51 degrees and mostly sunny in Springfield, with a high of 58.';
  if (/shopping|grocer/.test(t)) {
    const l = h.lists[0], m = /\badd (.+?) to (the |my )?(shopping|grocery)/.exec(t);
    if (m) { l.items.unshift({ id: 'li' + Date.now(), text: m[1][0].toUpperCase() + m[1].slice(1), done: false }); return 'Added ' + m[1] + ' to the shopping list.'; }
    const open = l.items.filter((x) => !x.done).map((x) => x.text); return open.length ? 'On the shopping list: ' + open.slice(0, 6).join(', ') + '.' : 'The shopping list is empty.';
  }
  const d = find(), pct = /(\d{1,3}) ?(%|percent)/.exec(t);
  if (/which lights|what lights|lights (are )?on|any lights/.test(t) && !(d && d.type === 'light' && /\b(turn|switch|set)\b/.test(t))) { const on = lights(); return on.length ? on.length + ' lights are on: ' + on.slice(0, 6).map((x) => x.name).join(', ') + '.' : 'Every light is off.'; }
  if (/\b(all|every) (the )?lights? off\b|turn off (all|every)/.test(t)) { lights().forEach((x) => { x.on = false; }); return 'Done — every light is off.'; }
  if (!d && /\blights?\b/.test(t)) { const on = lights(); return 'The demo house has no light by that name. ' + (on.length ? on.length + ' lights are on: ' + on.slice(0, 4).map((x) => x.name).join(', ') + '.' : 'Every light is off.'); }
  if (!d) return 'In the demo house I can switch lights and plugs, set brightness, check the locks and the garage, read the weather and the shopping list. Try “Which lights are on?”';
  const lockish = d.type === 'lock', ask = /^(is|are|was|did|does|whats|what|which|how)\b/.test(t);
  if (lockish) {
    if (ask) return 'The ' + d.name + ' is ' + (d.kind === 'garage' ? (d.locked ? 'closed' : 'open') : (d.locked ? 'locked' : 'unlocked')) + '.';
    if (/\bunlock|open\b/.test(t)) { d.locked = false; return 'The ' + d.name + ' is ' + (d.kind === 'garage' ? 'open' : 'unlocked') + ' — in the demo house only.'; }
    if (/\block|close|shut\b/.test(t) && !/\bis\b/.test(t)) { d.locked = true; return 'The ' + d.name + ' is ' + (d.kind === 'garage' ? 'closed' : 'locked') + '.'; }
    return 'The ' + d.name + ' is ' + (d.kind === 'garage' ? (d.locked ? 'closed' : 'open') : (d.locked ? 'locked' : 'unlocked')) + '.';
  }
  if (d.type === 'thermostat') { const m = /(\d{2})\b/.exec(t); if (m && /\bset|make|to\b/.test(t)) { d.target = +m[1]; return 'The ' + d.name + ' is set to ' + d.target + ' degrees.'; } return 'It’s ' + d.temp + ' degrees inside; the ' + d.name + ' is set to ' + d.target + '.'; }
  if (ask) return d.type === 'echo' || d.type === 'tv' ? 'The ' + d.name + ' is ' + (d.playing ? 'playing' + (d.track ? ' ' + d.track : '') : 'idle') + ' at volume ' + d.volume + '.' : 'The ' + d.name + ' is ' + (d.on ? 'on' + (d.type === 'light' && d.level ? ' at ' + d.level + ' percent' : '') : 'off') + '.';
  if (pct && d.type === 'light') { d.level = Math.max(1, Math.min(100, +pct[1])); d.on = true; return 'The ' + d.name + ' is at ' + d.level + ' percent.'; }
  if (/\b(turn|switch|put) (the )?.*\bon\b|\bon (the )?/.test(t) && /\b(turn|switch|put)\b/.test(t) && !/\boff\b/.test(t)) { d.on = true; return 'The ' + d.name + ' is on.'; }
  if (/\boff\b/.test(t) && /\b(turn|switch|put)\b/.test(t)) { d.on = false; return 'The ' + d.name + ' is off.'; }
  if (d.type === 'echo' || d.type === 'tv') return 'The ' + d.name + ' is ' + (d.playing ? 'playing' + (d.track ? ' ' + d.track : '') : 'idle') + ' at volume ' + d.volume + '.';
  return 'The ' + d.name + ' is ' + (d.on ? 'on' + (d.type === 'light' && d.level ? ' at ' + d.level + ' percent' : '') : 'off') + '.';
}
function cam(id, name, room, scene, doorbell) {
  return { id, name, type: 'camera', kind: 'demo', brand: 'demo', room, doorbell: !!doorbell, online: true, live: true, snapshot: 'demo/' + scene + '.jpg', maker: 'Demo', about: doorbell ? 'Video doorbell' : 'Camera', event: 'Motion 6m ago' };
}

class DemoHub {
  constructor(store) { this.store = store; this.homes = new Map(); this.streams = new Map(); }
  cfg() { return this.store.config.demoAccount || null; }
  enabled() { const c = this.cfg(); return !!(c && c.enabled && c.username); }
  // Settings → Users: turn on, new password, off
  info() { const c = this.cfg() || {}; return { enabled: !!c.enabled, username: c.username || 'appreview', password: c.password || '' }; }
  set(b) {
    const c = Object.assign({ username: 'appreview' }, this.cfg() || {});
    if (b.username != null) { const u = String(b.username).trim(); if (!/^[\w.@-]{3,40}$/.test(u)) throw new Error('Pick a username (letters, numbers, . _ - @)'); c.username = u; }
    if (b.enabled != null) c.enabled = !!b.enabled;
    if (b.newPassword || (c.enabled && !c.password)) c.password = 'Demo-' + crypto.randomBytes(4).toString('hex');
    this.store.saveConfig({ demoAccount: c });
    if (!c.enabled) for (const k of Object.keys(this.store.sessions)) if (this.store.sessions[k].demo) delete this.store.sessions[k];
    this.store.saveSessions();
    return this.info();
  }
  matches(username, password) {
    const c = this.cfg();
    if (!this.enabled() || String(username || '').trim().toLowerCase() !== c.username.toLowerCase()) return false;
    const a = Buffer.from(String(password || '')), b = Buffer.from(c.password || '');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  home(key) {
    let h = this.homes.get(key);
    if (!h || Date.now() - h.t > 6 * 3600e3) { h = house(); this.homes.set(key, h); this.forgetHealth(key); setTimeout(() => { if (this.homes.get(key) === h) this.homes.delete(key); this.forgetHealth(key); }, 6 * 3600e3 + 1000).unref(); }   // each reviewer gets a fresh house; resets after 6 h
    return h;
  }
  // what a reviewer typed or sent from Apple Health goes with the house: after 6 h, also when nobody comes back
  forgetHealth(key) { const c = this.health && this.health.store.config; if (c && c.health) delete c.health['demo-' + key]; }
  state(key) {
    const h = this.home(key);
    return { connection: { mode: 'live', message: 'Demo home' }, demo: false, demoAccount: true, rooms: ROOMS, images: {}, devices: h.devices, hiddenDevices: [], cameras: [], routines: h.routines, skills: [],
      ring: { mode: 'off' }, camStatus: {}, alerts: [], ai: { mode: 'off', enabled: false }, location: 'Springfield', homeName: 'Demo House', webcams: [], houseModel: null, calendar: { calendars: [], events: [] } };
  }
  me(sess) {
    return { user: sess.user, demo: true, clientId: sess.client || 'demo', client: { name: 'Demo screen', prefs: {} }, clients: [], internet: true, externalUrl: '', setupDone: true,
      role: 'member', perms: ['control', 'live'], name: 'App Review', avatar: null, home: { name: 'Demo House', location: { name: 'Springfield' } }, atHome: true };
  }
  async voiceInfo(h) {
    const t = h.talk || {}, base = this.voice ? await this.voice.info(null).catch(() => null) : null;
    return { stt: { running: !!(base && base.stt.running) }, tts: { running: !!(base && base.tts.running), voice: (base && base.tts.voice) || 'af_heart' },
      mix: { friendly: 2, sarcastic: 0, mean: 0, funny: 1, formal: 0 }, me: { mix: t.mix, voice: t.voice }, traits: ['friendly', 'sarcastic', 'mean', 'funny', 'formal'], ai: !!(base && base.ai), demo: true };
  }
  emit(key) { const st = 'data: ' + JSON.stringify(this.state(key)) + '\n\n'; for (const r of this.streams.get(key) || []) r.write(st); }
  // Health page in the demo house (0.7.241): a separate Health with an in-memory store, so App Review can save stats, log food,
  // add medicines and turn on Apple Health without anything reaching the real house. No email, camera or Echo.
  async healthRoute(key, b, u, url) {
    const H = this.health, q = (n) => url.searchParams.get(n);
    switch (key) {
      case 'GET /api/health': return Object.assign(H.view(u), { ok: true, app: 'valu-dash', demo: true });
      case 'POST /api/health/profile': return { profile: H.setProfile(u, b) };
      case 'POST /api/health/plan': return { plan: await H.makePlan(u, b.ai) };
      case 'POST /api/health/log': return { log: H.log(u, b) };
      case 'POST /api/health/weight': return { weights: H.addWeight(u, b.lb) };
      case 'GET /api/health/video': return H.video(q('q'));
      case 'POST /api/health/med': return { med: H.setMed(u, b) };
      case 'POST /api/health/take': return { taken: H.take(u, b) };
      case 'POST /api/health/apple': return H.apple(u, b);
      case 'GET /api/health/coach': return { say: H.coachLine(u) };
      case 'POST /api/health/food': return { added: await H.addFood(u, b, b.barcode ? 'barcode' : 'typed') };
      case 'POST /api/health/food/edit': return { list: H.editFood(u, b) };
      case 'POST /api/health/food/lookup': return b.barcode ? { items: [await H.food.barcode(b.barcode)] } : { items: await H.food.parse(String(b.text || '')) };
      case 'GET /api/health/day': return H.dayView(u, q('d'));
      case 'POST /api/health/claim': return H.claim(u, b);
      case 'POST /api/health/report': { const r = H.report(u, b.d || require('./health').day()); return { report: r, push: false, mail: b.mail ? 'not sent — the demo house has no email' : null }; }
      case 'GET /api/health/vision': return { model: 'qwen2.5vl:7b', ok: false, err: 'Not in the demo house' };
      default: throw new Error('Not available in the demo house');
    }
  }
  // Answers a request from a demo session. Returns true when it sent a reply.
  async serve(req, res, url, sess, send, body) {
    const key = req.method + ' ' + url.pathname, k = sess.key, h = this.home(k);
    if (key === 'GET /api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\ndata: ' + JSON.stringify(this.state(k)) + '\n\n');
      if (!this.streams.has(k)) this.streams.set(k, new Set());
      this.streams.get(k).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); this.streams.get(k).delete(res); });
      return;
    }
    if (key === 'GET /api/cameras/snapshot') {
      const c = h.devices.find((d) => d.id === url.searchParams.get('id') && d.type === 'camera');
      res.writeHead(302, { Location: '/' + (c ? c.snapshot : 'demo/porch.jpg'), 'Cache-Control': 'no-store' }); return res.end();
    }
    if (key === 'GET /api/voice/clip') {   // a spoken reply made for this demo session (the hub's own voice engine)
      const buf = this.voice && this.voice.clip(url.searchParams.get('id')); if (!buf) return send(res, 404, { error: 'That reply has expired' });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=600' }); return res.end(buf);
    }
    if ((url.pathname === '/api/health' || url.pathname.startsWith('/api/health/')) && this.health) {   // Health page: its own pretend data, kept in memory
      let hb = {}; try { if (req.method === 'POST') hb = await body(req); } catch (e) { return send(res, 400, { error: e.message }); }
      try { return send(res, 200, await this.healthRoute(key, hb, 'demo-' + k, url)); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/img/')) return false;   // the page itself, icons, demo pictures
    let b = {};
    try { if (req.method === 'POST') b = await body(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const list = () => h.lists.find((x) => x.id === b.list) || h.lists[0];
    const out = (o) => send(res, 200, o);
    switch (key) {
      case 'GET /api/setup/status': return out({ needsAccount: false, setupDone: true, authed: true, user: sess.user, internet: true, demo: true });
      case 'GET /api/me': return out(this.me(sess));
      case 'GET /api/state': return out(this.state(k));
      case 'POST /api/auth/logout': delete this.store.sessions[k]; this.homes.delete(k); this.forgetHealth(k); this.store.saveSessions(); res.setHeader('Set-Cookie', 'vd_session=; Path=/; Max-Age=0'); return out({ ok: true });
      case 'POST /api/device': {
        const d = h.devices.find((x) => x.id === b.id); if (!d) return send(res, 400, { error: 'Unknown device' });
        if (d.type !== 'camera') {
          const p = b.patch || {}, ok = ['on', 'level', 'color', 'locked', 'target', 'mode', 'volume', 'playing', 'open'];
          ok.forEach((f) => { if (p[f] !== undefined) d[f] = p[f]; });
          if (p.level != null && d.type === 'light') d.on = p.level > 0;
          if (d.type === 'thermostat') d.heating = d.mode === 'heat' && d.target > d.temp;
        }
        setTimeout(() => this.emit(k), 200); return out({ ok: true });
      }
      case 'POST /api/routine': return out({ ok: true });
      case 'GET /api/lists': return out({ lists: h.lists.map((l) => ({ id: l.id, name: l.name, count: l.items.filter((x) => !x.done).length })) });
      case 'POST /api/lists/items': return out({ list: list().id, items: list().items, suggest: [] });
      case 'POST /api/lists/add': { const l = list(); l.items.unshift({ id: 'li' + Date.now(), text: String(b.text || '').slice(0, 120), done: false }); return out({ items: l.items, suggest: [] }); }
      case 'POST /api/lists/set': { const l = list(); l.items.forEach((x) => { if (x.id === b.id) x.done = !!b.done; }); return out({ items: l.items }); }
      case 'POST /api/lists/remove': { const l = list(); l.items = l.items.filter((x) => x.id !== b.id); return out({ items: l.items }); }
      case 'GET /api/looks': return out({ looks: h.looks });
      case 'POST /api/looks/save': { const lk = Object.assign({}, b, { id: b.id || 'lk' + Date.now() }); h.looks = h.looks.filter((x) => x.id !== lk.id).concat([lk]); return out({ looks: h.looks }); }
      case 'GET /api/pics': return out({});
      case 'GET /api/weather': return out({ place: 'Springfield', current: { temperature_2m: 51, apparent_temperature: 48, relative_humidity_2m: 62, weather_code: 1, wind_speed_10m: 6, is_day: 1 }, daily: { time: [], weather_code: [], temperature_2m_max: [], temperature_2m_min: [] } });
      case 'POST /api/agent': return out({ ok: true, reply: 'This is the demo house — on a real hub this would run your command.' });
      case 'GET /api/client': case 'POST /api/client': return out({ ok: true, prefs: {} });
      case 'POST /api/notify/token': case 'POST /api/listsync/apple': case 'POST /api/device/look': return out({ ok: true });
      case 'GET /api/matter': return out({ bridges: [], devices: [], demo: true });
      case 'GET /api/matter/known': return out({ devices: [] });
      // Talk to Dash in the demo house: real speech-to-text and voice (they never touch the house), answers from the pretend house
      case 'GET /api/voice': return out(await this.voiceInfo(h));
      case 'GET /api/voice/voices': try { return out({ voices: this.voice ? await this.voice.voices() : [] }); } catch (e) { return out({ voices: [] }); }
      case 'POST /api/voice/settings': { const me = b.me || {}; h.talk = h.talk || {}; if (me.mix) h.talk.mix = Object.assign({}, h.talk.mix, me.mix); if (me.voice) h.talk.voice = String(me.voice).slice(0, 80); return out(await this.voiceInfo(h)); }
      case 'POST /api/voice/turn': {
        const t0 = Date.now(), tm = {}; let heard = '';
        try { heard = b.text ? String(b.text).trim().slice(0, 300) : (this.voice ? await this.voice.hear(Buffer.from(String(b.audio || ''), 'base64'), b.mime) : ''); }
        catch (e) { return out({ heard: '', reply: 'Speech-to-text isn’t available right now — type your question instead.', ms: {} }); }
        tm.hear = Date.now() - t0;
        if (!heard) return out({ heard: '', reply: 'I didn’t catch that.', ms: tm });
        const plain = talk(h, heard); tm.think = Date.now() - t0 - tm.hear;
        setTimeout(() => this.emit(k), 200);
        const mix = Object.assign({ friendly: 2, sarcastic: 0, mean: 0, funny: 1, formal: 0 }, (h.talk || {}).mix);
        let reply = plain; if (this.voice) reply = await this.voice.style(plain, mix, heard, 7000).catch(() => plain);
        tm.style = Date.now() - t0 - tm.hear - tm.think;
        const audio = this.voice ? await this.voice.speak(reply, (h.talk || {}).voice).catch(() => null) : null;
        tm.speak = Date.now() - t0 - tm.hear - tm.think - tm.style;
        return out({ heard, plain, reply, audio, ms: tm });
      }
      default:
        if (req.method === 'GET') return out({});   // screens that open but have nothing to show in the demo
        return send(res, 403, { error: 'Not available in the demo house' });
    }
  }
}
module.exports = DemoHub;
