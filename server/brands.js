// Direct brand accounts (official, public APIs only): LIFX and SwitchBot (WonderLabs).
// Once linked, matching devices are switched straight through the brand (about a second), report their
// real model, and get extra controls Alexa doesn't offer (LIFX colours, effects and scenes).
const crypto = require('crypto');

const EAUTH = 'https://auth.ecobee.com', ECID = '183eORFPlXyz9BbDZwqexHPBQoVjgadh', EREDIR = 'https://www.ecobee.com/home/authCallback';
const ECOBEE_MODELS = { idtSmart: 'ecobee Smart Thermostat', idtEms: 'ecobee Smart EMS', siSmart: 'ecobee Si', siEms: 'ecobee Si EMS', athenaSmart: 'ecobee3', athenaEms: 'ecobee3 EMS', corSmart: 'Carrier Côr', nikeSmart: 'ecobee3 lite', nikeEms: 'ecobee3 lite EMS', apolloSmart: 'ecobee4', vulcanSmart: 'ecobee SmartThermostat', aresSmart: 'ecobee Smart Thermostat Premium', artemisSmart: 'ecobee Smart Thermostat Enhanced', attisRetail: 'ecobee Smart Thermostat Essential' };
const ecobeeState = (t) => { const rt = t.runtime || {}, st = t.settings || {}, eq = String(t.equipmentStatus || ''); return { temp: rt.actualTemperature != null ? Math.round(rt.actualTemperature / 10) : undefined, humidity: rt.actualHumidity, target: st.hvacMode === 'cool' ? Math.round((rt.desiredCool || 0) / 10) : Math.round((rt.desiredHeat || 0) / 10), mode: st.hvacMode, heating: /heat|aux/i.test(eq), cooling: /cool/i.test(eq) }; };
const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hex2rgb = (h) => { const n = parseInt(String(h).slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };

class Brands {
  constructor(store) { this.store = store; this.lists = {}; this.timer = null; this.onState = null; }
  cfg() { return this.store.config.brands || {}; }
  save(patch) { this.store.saveConfig({ brands: Object.assign({}, this.cfg(), patch) }); }
  linked(b) { const c = this.cfg()[b]; return !!(c && (c.token || c.refresh)); }
  map(b) { return (this.cfg()[b] || {}).map || {}; }
  owner(id) { const m = /^br:(\w+):/.exec(String(id)); if (m) return this.linked(m[1]) ? m[1] : null; for (const b of ['lifx', 'switchbot', 'ecobee', 'leviton', 'meross']) if (this.linked(b) && this.map(b)[id]) return b; return null; }
  // ---------- devices of their own (no Alexa needed) ----------
  // Without Alexa every device from a brand sign-in shows up by itself. With Alexa, the ones that match an
  // Alexa device speed that one up instead, and any that don't match can be added on their own.
  item(id) { const m = /^br:(\w+):(.+)$/.exec(String(id)); if (!m) return null; return ((this.items || {})[m[1]] || []).find((x) => String(x.ext) === m[2]) || null; }
  alone(b, it) { const c = this.cfg()[b] || {}; if ((c.alone || {})[it.ext] === false) return false; if ((c.alone || {})[it.ext]) return true; return !it.matched && !(this.alexaLive && this.alexaLive()); }
  setAlone(b, ext, on) { const c = Object.assign({}, this.cfg()[b] || {}), a = Object.assign({}, c.alone || {}); a[ext] = !!on; c.alone = a; this.save({ [b]: c }); }
  kindOf(b, it) {
    const t = String((it.caps || {}).type || ''), c = it.caps || {};
    if (b === 'ecobee') return { type: 'thermostat' };
    if (b === 'lifx') return { type: 'light', rgb: c.has_color !== false, dim: true };
    if (b === 'leviton') return c.dim ? { type: 'light', dim: true } : { type: 'switch' };
    if (b === 'meross') return /MSG/i.test(it.model || '') ? { type: 'lock', kind: 'garage' } : c.light ? { type: 'light', dim: true } : { type: 'plug' };
    if (b === 'switchbot') {
      if (/^bot$/i.test(t)) return { type: 'switch', press: true };
      if (/plug|relay/i.test(t)) return { type: 'plug' };
      if (/bulb|strip|ceiling|light/i.test(t)) return { type: 'light', rgb: /bulb|strip/i.test(t), dim: true };
      if (/curtain|blind|shade/i.test(t)) return { type: 'blind' };
      if (/lock/i.test(t)) return { type: 'lock' };
      if (/humidifier|fan|purifier/i.test(t)) return { type: 'fan' };
      if (/meter|contact|motion/i.test(t)) return { type: 'sensor', kind: /motion/i.test(t) ? 'motion' : /contact/i.test(t) ? 'contact' : 'temp' };
      return null;
    }
    return null;
  }
  devices() {
    const out = [], NAME = { lifx: 'LIFX', switchbot: 'SwitchBot', ecobee: 'ecobee', leviton: 'Leviton', meross: 'Meross' };
    this.st = this.st || {};
    for (const b of Object.keys(NAME)) {
      if (!this.linked(b)) continue;
      ((this.items || {})[b] || []).forEach((it) => {
        if (!this.alone(b, it)) return;
        const k = this.kindOf(b, it); if (!k) return;
        const id = 'br:' + b + ':' + it.ext, st = Object.assign({}, it.st || {}, it.on != null ? { on: it.on } : {}, it.level != null ? { level: it.level } : {}, this.st[id] || {});
        out.push(Object.assign({ id, name: it.name, maker: NAME[b], model: it.model, direct: b, online: true, brandOwn: true }, k, st, b === 'lifx' ? { lifxCaps: it.caps || {} } : {}));
      });
    }
    return out;
  }
  remember(id, patch) { this.st = this.st || {}; this.st[id] = Object.assign({}, this.st[id] || {}, patch); }
  model(id) { const b = this.owner(id); if (!b) return null; const m = this.map(b)[id]; return m ? m.model : (this.item(id) || {}).model || null; }
  status() {
    const out = {};
    for (const b of ['lifx', 'switchbot', 'ecobee', 'leviton', 'meross']) out[b] = { linked: this.linked(b), matched: Object.keys(this.map(b)).length, list: (this.lists[b] || null) && this.lists[b].map((l) => Object.assign({}, l, { alone: this.alone(b, Object.assign({ ext: l.ext, matched: l.matched })) })) };
    return out;
  }

  // ---------- LIFX (cloud.lifx.com → Settings → Personal access tokens) ----------
  async lifx(method, p, body) {
    const r = await fetch('https://api.lifx.com/v1' + p, { method, headers: { Authorization: 'Bearer ' + this.cfg().lifx.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) throw new Error('LIFX didn’t accept that token');
    if (!r.ok) throw new Error((j && j.error) || ('LIFX said ' + r.status));
    return j;
  }
  // ---------- SwitchBot (app → Profile → Preferences → tap App Version 10× → Developer Options) ----------
  async sbot(method, p, body) {
    const c = this.cfg().switchbot, t = String(Date.now()), nonce = crypto.randomUUID();
    const sign = crypto.createHmac('sha256', c.secret).update(c.token + t + nonce).digest('base64');
    const r = await fetch('https://api.switch-bot.com/v1.1' + p, { method, headers: { Authorization: c.token, sign, t, nonce, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 || j.statusCode === 401) throw new Error('SwitchBot didn’t accept that token and secret');
    if (!r.ok || (j.statusCode && j.statusCode !== 100)) throw new Error(j.message || ('SwitchBot said ' + r.status));
    return j.body;
  }

  async link(brand, creds, devices) {
    if (brand === 'lifx') this.save({ lifx: { token: String(creds.token || '').trim(), map: {} } });
    else if (brand === 'switchbot') this.save({ switchbot: { token: String(creds.token || '').trim(), secret: String(creds.secret || '').trim(), map: {} } });
    else if (brand === 'ecobee') { const t = await this.ecobeeLogin(creds); if (t.mfa) return t; this.save({ ecobee: { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 - 60e3, map: {} } }); }
    else if (brand === 'meross') { const t = await this.merLogin(creds.email, creds.password, creds.code); if (t.mfa) return t; this.save({ meross: { token: t.token, key: t.key, user: t.userid, domain: t.domain, ips: {}, map: {} } }); }
    else if (brand === 'leviton') { const t = await this.levLogin(creds.email, creds.password); this.save({ leviton: { token: t.id, user: t.userId, email: String(creds.email).trim(), password: String(creds.password), map: {} } }); }
    else throw new Error('That brand has no public sign-in yet');
    try { return await this.sync(brand, devices); } catch (e) { this.unlink(brand); throw e; }
  }
  // you pick which Alexa device is which brand device (when the names differ)
  match(brand, ext, id) {
    const c = Object.assign({}, this.cfg()[brand] || {}), map = Object.assign({}, c.map || {});
    Object.keys(map).forEach((k) => { if (map[k].ext === ext || k === id) delete map[k]; });
    const it = ((this.items || {})[brand] || []).find((x) => x.ext === ext) || {};
    if (id) map[id] = { ext, model: it.model, caps: it.caps, manual: true };
    c.map = map; this.save({ [brand]: c });
    (this.lists[brand] || []).forEach((l) => { if (l.ext === ext) { l.matched = !!id; l.id = id || null; } else if (l.id === id) { l.matched = false; l.id = null; } });
    return { ok: true, list: this.lists[brand], matched: Object.keys(map).length };
  }
  unlink(brand) { const c = Object.assign({}, this.cfg()); delete c[brand]; this.store.saveConfig({ brands: c }); delete this.lists[brand]; }

  async sync(brand, devices) {
    let items = [];
    if (brand === 'lifx') items = (await this.lifx('GET', '/lights/all')).map((l) => ({ ext: l.id, name: l.label, model: (l.product && l.product.name) || 'LIFX', caps: (l.product && l.product.capabilities) || {}, on: l.power === 'on', level: Math.round((l.brightness || 0) * 100) }));
    else if (brand === 'switchbot') { const b = await this.sbot('GET', '/devices'); items = (b.deviceList || []).map((d) => ({ ext: d.deviceId, name: d.deviceName, model: 'SwitchBot ' + (d.deviceType || ''), caps: { type: d.deviceType } })); }
    else if (brand === 'ecobee') items = (await this.ecobeeList()).map((t) => ({ ext: t.identifier, name: t.name, model: ECOBEE_MODELS[t.modelNumber] || ('ecobee ' + (t.modelNumber || '')), caps: { thermostat: true }, st: ecobeeState(t) }));
    else if (brand === 'leviton') items = (await this.levSwitches()).map((w) => ({ ext: w.id, name: w.name, model: 'Leviton ' + (w.model || ''), caps: { dim: w.canSetLevel !== false && /DW|D2|DN|dim/i.test(w.model || '') }, st: { on: w.power === 'ON', level: w.brightness } }));
    else if (brand === 'meross') items = await this.merDevices();
    const keep = devices == null, map = keep ? Object.assign({}, this.map(brand)) : {}, old = this.map(brand), maker = { lifx: /lifx/i, switchbot: /switchbot|wonderlabs/i, ecobee: /ecobee|carrier/i, leviton: /leviton/i, meross: /meross/i }[brand];
    if (keep) items.forEach((it) => { const id = Object.keys(map).find((k) => map[k].ext === it.ext); if (id) it.matched = id; });
    else items.forEach((it) => {
      // a match you made yourself always stays
      const mine = Object.keys(old).find((k) => old[k].ext === it.ext && old[k].manual);
      if (mine) { map[mine] = Object.assign({}, old[mine], { model: it.model, caps: it.caps }); it.matched = mine; return; }
      const d = (devices || []).find((x) => norm(x.name) === norm(it.name) && maker.test(x.maker || '')) || (devices || []).find((x) => norm(x.name) === norm(it.name)); if (d && !map[d.id]) { map[d.id] = { ext: it.ext, model: it.model, caps: it.caps }; it.matched = d.id; } });
    const c = Object.assign({}, this.cfg()[brand], { map }); this.save({ [brand]: c });
    this.lists[brand] = items.map((i) => ({ name: i.name, model: i.model, matched: !!i.matched, ext: i.ext, id: i.matched || null }));
    this.items = this.items || {}; this.items[brand] = items;
    if (brand === 'lifx') this.pushStates(items);
    if (this.onState) items.forEach((it) => { if (it.matched && it.st) this.onState(it.matched, it.st); });
    return { devices: items.length, matched: Object.keys(map).length, list: this.lists[brand] };
  }
  pushStates(items) {
    if (!this.onState) return;
    const m = this.map('lifx');
    Object.entries(m).forEach(([id, v]) => { const it = items.find((x) => x.ext === v.ext); if (it) this.onState(id, { on: it.on, level: it.level }); });
  }
  start() {
    clearInterval(this.timer);
    ['lifx', 'switchbot', 'ecobee', 'leviton', 'meross'].forEach((b) => { if (this.linked(b)) this.sync(b, null).then(() => this.onList && this.onList(), () => {}); });
    this.timer = setInterval(() => {
      ['ecobee', 'leviton', 'meross'].forEach((b) => { if (this.linked(b)) this.sync(b, null).then(() => { this.st = {}; if (this.onList) this.onList(); }, () => {}); });
      if (this.linked('switchbot') && (!this.sbAt || Date.now() - this.sbAt > 30 * 60e3)) { this.sbAt = Date.now(); this.sync('switchbot', null).then(() => this.onList && this.onList(), () => {}); }
      if (!this.linked('lifx')) return;
      this.lifx('GET', '/lights/all').then((ls) => { const L = ls.map((l) => ({ ext: l.id, on: l.power === 'on', level: Math.round((l.brightness || 0) * 100) })); this.pushStates(L); ((this.items || {}).lifx || []).forEach((it) => { const x = L.find((y) => y.ext === it.ext); if (x) { it.on = x.on; it.level = x.level; } }); Object.keys(this.st || {}).filter((k) => /^br:lifx:/.test(k)).forEach((k) => delete this.st[k]); if (this.onList) this.onList(); }, () => {});
    }, 60e3);
  }

  async control(id, patch) {
    const b = this.owner(id); if (!b) throw new Error('Not linked');
    const m = this.map(b)[id] || this.item(id); if (!m) throw new Error('That device isn’t in your ' + b + ' account any more');
    if (/^br:/.test(id)) { const p2 = {}; ['on', 'level', 'color', 'target', 'mode', 'locked'].forEach((k) => { if (k in patch) p2[k] = patch[k]; }); if (p2.level != null && patch.on !== false) p2.on = true; this.remember(id, p2); }
    if (b === 'lifx') {
      const st = { duration: 0.4 };
      if ('on' in patch) st.power = patch.on ? 'on' : 'off';
      if ('level' in patch) { st.brightness = Math.max(0.01, Math.min(1, +patch.level / 100)); if (patch.on !== false) st.power = 'on'; }
      if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) { st.color = patch.color; st.power = 'on'; }
      if (patch.kelvin) { st.color = 'kelvin:' + Math.max(1500, Math.min(9000, Math.round(+patch.kelvin))); st.power = 'on'; }
      return this.lifx('PUT', '/lights/id:' + m.ext + '/state', st);
    }
    if (b === 'ecobee') return this.ecobeeControl(m.ext, patch);
    if (b === 'meross') { if (/MSG/i.test(m.model || '')) throw new Error('garage opener — Alexa opens and closes it'); return this.merControl(m.ext, patch); }
    if (b === 'leviton') { const body = {}; if ('on' in patch) body.power = patch.on ? 'ON' : 'OFF'; if ('level' in patch) { body.brightness = Math.max(1, Math.min(100, Math.round(+patch.level))); if (patch.on !== false) body.power = 'ON'; } return this.lev('PUT', '/IotSwitches/' + m.ext, body); }
    const cmd = (command, parameter) => this.sbot('POST', '/devices/' + m.ext + '/commands', { command, parameter: parameter == null ? 'default' : parameter, commandType: 'command' });
    if (/^bot$/i.test((m.caps || {}).type || '') && 'on' in patch) return cmd('press');
    if ('level' in patch && patch.on !== false) await cmd('setBrightness', Math.max(1, Math.min(100, Math.round(+patch.level))));
    else if ('on' in patch) await cmd(patch.on ? 'turnOn' : 'turnOff');
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) await cmd('setColor', hex2rgb(patch.color).join(':'));
  }

  // ---------- ecobee: the same email + password sign-in as ecobee.com (what Home Assistant uses since 2026.3) ----------
  async ecobeeLogin(creds) {
    const jar = new Map(), keepCookies = (r) => (r.headers.getSetCookie ? r.headers.getSetCookie() : []).forEach((c) => { const kv = c.split(';')[0], i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); });
    const cookie = () => [...jar].map(([k, v]) => k + '=' + v).join('; ');
    const go = async (url, opt) => { const r = await fetch(url, Object.assign({ redirect: 'manual', signal: AbortSignal.timeout(15000) }, opt, { headers: Object.assign({ cookie: cookie(), 'User-Agent': 'Mozilla/5.0 ValuDash' }, (opt || {}).headers) })); keepCookies(r); return r; };
    const follow = async (r, url) => { for (let i = 0; i < 10; i++) { if (r.status < 300 || r.status > 399) return url; const nx = new URL(r.headers.get('location'), url).href; if (!nx.startsWith(EAUTH)) return nx; url = nx; r = await go(url); } throw new Error('ecobee sign-in went round in circles'); };
    const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
    const state = (u) => (/[?&]state=([^&]+)/.exec(u) || [])[1] || '';
    let landed;
    if (creds.code && this.ecoMfa) {   // second step: the code from the text or authenticator app
      const c = this.ecoMfa; c.jar.forEach((v, k) => jar.set(k, v));
      const r = await go(c.url, form({ state: state(c.url), code: String(creds.code).trim() }));
      if (r.status === 400) throw new Error('ecobee didn’t accept that code');
      landed = await follow(r, c.url); this.ecoVerifier = c.verifier;
      if (/\/u\/mfa-/.test(landed)) throw new Error('ecobee didn’t accept that code');
    } else {
      const verifier = crypto.randomBytes(32).toString('base64url'), challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const q = new URLSearchParams({ response_type: 'code', client_id: ECID, redirect_uri: EREDIR, audience: 'https://prod.ecobee.com/api/v1', scope: 'openid offline_access smartWrite piiWrite piiRead smartRead deleteGrants', code_challenge: challenge, code_challenge_method: 'S256' });
      let url = EAUTH + '/authorize?' + q, r = await go(url); url = await follow(r, url);
      if (!/\/u\/login\/identifier/.test(url)) throw new Error('ecobee changed its sign-in page');
      r = await go(url, form({ state: state(url), username: String(creds.email || '').trim() })); const pw = await follow(r, url);
      if (!/\/u\/login\/password/.test(pw)) throw new Error('ecobee didn’t recognise that email');
      r = await go(pw, form({ state: state(pw), username: String(creds.email || '').trim(), password: String(creds.password || '') }));
      landed = await follow(r, pw); this.ecoVerifier = verifier;
      if (/\/u\/mfa-(otp|sms)-challenge/.test(landed)) { this.ecoMfa = { url: landed, jar: new Map(jar), verifier }; return { mfa: true, message: 'ecobee sent you a code — type it in and tap Connect again' }; }
      if (/\/u\/login\/password/.test(landed)) throw new Error('ecobee says that password is wrong');
      if (/\/u\/custom-prompt/.test(landed)) throw new Error('Sign in once at ecobee.com in a browser to accept their new terms, then try again');
    }
    const code = (/[?&]code=([^&]+)/.exec(landed) || [])[1]; if (!code) throw new Error('ecobee sign-in didn’t finish');
    const t = await (await fetch(EAUTH + '/oauth/token', form({ grant_type: 'authorization_code', code: decodeURIComponent(code), code_verifier: this.ecoVerifier, client_id: ECID, redirect_uri: EREDIR }))).json();
    if (!t.access_token || !t.refresh_token) throw new Error('ecobee didn’t hand over access');
    this.ecoMfa = null; return t;
  }
  async ecobeeToken() {
    const c = this.cfg().ecobee; if (c.access && Date.now() < c.exp) return c.access;
    const r = await fetch(EAUTH + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: ECID }).toString(), signal: AbortSignal.timeout(15000) });
    const t = await r.json(); if (!t.access_token) throw new Error('ecobee sign-in expired — connect ecobee again');
    this.save({ ecobee: Object.assign({}, c, { access: t.access_token, refresh: t.refresh_token || c.refresh, exp: Date.now() + (t.expires_in || 3600) * 1000 - 60e3 }) });
    return t.access_token;
  }
  async ecobeeApi(method, p, body) {
    const r = await fetch('https://api.ecobee.com/1/' + p, { method, headers: { Authorization: 'Bearer ' + await this.ecobeeToken(), 'Content-Type': 'application/json;charset=UTF-8' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({})); if (!r.ok || (j.status && j.status.code)) throw new Error((j.status && j.status.message) || ('ecobee said ' + r.status)); return j;
  }
  async ecobeeList() { const sel = { selection: { selectionType: 'registered', selectionMatch: '', includeRuntime: true, includeSettings: true, includeEquipmentStatus: true } }; return (await this.ecobeeApi('GET', 'thermostat?format=json&body=' + encodeURIComponent(JSON.stringify(sel)))).thermostatList || []; }
  async ecobeeControl(ext, patch) {
    const sel = { selectionType: 'thermostats', selectionMatch: ext };
    if (patch.mode) await this.ecobeeApi('POST', 'thermostat?format=json', { selection: sel, thermostat: { settings: { hvacMode: { auto: 'auto', heat: 'heat', cool: 'cool', off: 'off', eco: 'auto' }[String(patch.mode).toLowerCase()] || 'auto' } } });
    if (patch.target != null) { const t = Math.round(+patch.target * 10); await this.ecobeeApi('POST', 'thermostat?format=json', { selection: sel, functions: [{ type: 'setHold', params: { holdType: 'nextTransition', heatHoldTemp: t, coolHoldTemp: t + 30 } }] }); }
  }
  // ---------- Meross: account sign-in for the list and the device key, then switched locally over your Wi-Fi ----------
  async merPost(base, p, params, token) {
    const enc = Buffer.from(JSON.stringify(params)).toString('base64'), ts = Date.now(), nonce = crypto.randomBytes(8).toString('hex').toUpperCase();
    const r = await fetch(base + p, { method: 'POST', headers: { AppVersion: '0.4.9.0', Authorization: token ? 'Basic ' + token : 'Basic', vender: 'meross', AppType: 'MerossIOT', AppLanguage: 'EN', 'User-Agent': 'MerossIOT/0.4.9.0', 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: enc, sign: crypto.createHash('md5').update('23x17ahWarFH6w29' + ts + nonce + enc).digest('hex'), timestamp: ts, nonce }), signal: AbortSignal.timeout(15000) });
    return r.json();
  }
  async merLogin(email, password, code, base) {
    base = base || 'https://iotx-us.meross.com';
    const data = { email: String(email || '').trim(), password: crypto.createHash('md5').update(String(password || '')).digest('hex'), accountCountryCode: 'us', encryption: 1, agree: 1, mobileInfo: { deviceModel: 'ValuDash', mobileOsVersion: '1', mobileOs: 'Linux', uuid: crypto.randomUUID(), carrier: '' } };
    if (code) data.mfaCode = String(code).trim();
    const j = await this.merPost(base, '/v1/Auth/signIn', data);
    if (j.apiStatus === 1030 && j.data && j.data.domain && base !== j.data.domain) return this.merLogin(email, password, code, j.data.domain);
    if (j.apiStatus === 1033) return { mfa: true, message: 'Meross sent you a code — type it in and tap Connect again' };
    if (j.apiStatus === 1032) throw new Error('Meross didn’t accept that code');
    if (j.apiStatus === 1004) throw new Error('Meross says that email or password is wrong');
    if (j.apiStatus !== 0 || !j.data) throw new Error('Meross sign-in failed (' + (j.info || j.apiStatus) + ')');
    return j.data;
  }
  merMsg(uuid, method, ns, payload) {
    const key = this.cfg().meross.key, id = crypto.randomBytes(16).toString('hex'), ts = Math.floor(Date.now() / 1000);
    return { header: { from: '/app/valudash/subscribe', messageId: id, method, namespace: ns, payloadVersion: 1, sign: crypto.createHash('md5').update(id + key + ts).digest('hex'), timestamp: ts, triggerSrc: 'Android', uuid }, payload: payload || {} };
  }
  async merLocal(ip, uuid, method, ns, payload, ms) {
    const r = await fetch('http://' + ip + '/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.merMsg(uuid, method, ns, payload)), signal: AbortSignal.timeout(ms || 4000) });
    const j = await r.json(); if (j.header && j.header.method === 'ERROR') throw new Error('Meross device said no'); return j;
  }
  // Find each Meross device on your Wi-Fi by asking every address on the home network who it is.
  async merScan() {
    const os = require('os'), nets = [];
    Object.values(os.networkInterfaces()).flat().forEach((n) => { if (n && n.family === 'IPv4' && !n.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(n.address) && !/^172\.(1[7-9]|2\d)\./.test(n.address)) nets.push(n.address.split('.').slice(0, 3).join('.')); });
    const ips = {}, list = [...new Set(nets)].flatMap((p) => Array.from({ length: 254 }, (_, i) => p + '.' + (i + 1)));
    const probe = async (ip) => { try { const j = await this.merLocal(ip, '', 'GET', 'Appliance.System.All', {}, 1500); const u = j.payload && j.payload.all && j.payload.all.system && j.payload.all.system.hardware && j.payload.all.system.hardware.uuid; if (u) ips[u] = ip; } catch (e) { /* not a Meross */ } };
    for (let i = 0; i < list.length; i += 48) await Promise.all(list.slice(i, i + 48).map(probe));
    return ips;
  }
  async merDevices() {
    const c = this.cfg().meross, j = await this.merPost(c.domain || 'https://iotx-us.meross.com', '/v1/Device/devList', {}, c.token);
    if (j.apiStatus === 1019 || j.apiStatus === 1022 || j.apiStatus === 1200) throw new Error('Meross sign-in expired — connect Meross again');
    const devs = j.data || [];
    let ips = c.ips || {};
    if (devs.some((d) => !ips[d.uuid]) && (!this.merScanned || Date.now() - this.merScanned > 30 * 60e3)) { this.merScanned = Date.now(); ips = Object.assign({}, ips, await this.merScan()); this.save({ meross: Object.assign({}, this.cfg().meross, { ips }) }); }
    const out = [];
    for (const d of devs) {
      let st; if (ips[d.uuid]) { try { const a = await this.merLocal(ips[d.uuid], d.uuid, 'GET', 'Appliance.System.All', {}, 3000), dg = (a.payload.all || {}).digest || {}; const tx = (dg.togglex && dg.togglex[0]) || dg.toggle; if (tx) st = { on: tx.onoff === 1 }; if (dg.light && dg.light.luminance != null) st = Object.assign(st || {}, { level: dg.light.luminance }); } catch (e) { /* asleep */ } }
      out.push({ ext: d.uuid, name: d.devName, model: 'Meross ' + String(d.deviceType || '').toUpperCase(), caps: { ip: ips[d.uuid] || null, light: /^msl/i.test(d.deviceType || '') }, st });
    }
    return out;
  }
  // Flash a Meross switch/bulb so you can see which one it is (never the garage opener)
  // Turn a Meross switch/plug/bulb on or off from the matching list, so you can see which one it is (never the garage opener)
  async power(brand, ext, on) {
    if (brand !== 'meross') throw new Error('On/Off here works for Meross right now');
    const it = ((this.items || {}).meross || []).find((x) => x.ext === ext);
    if (it && /MSG/i.test(it.model || '')) throw new Error('That’s the garage opener — open or close it from its own page');
    await this.merControl(ext, { on: !!on }); return { ok: true };
  }
  async blink(brand, ext) {
    if (brand !== 'meross') throw new Error('Blink works for Meross right now');
    const it = ((this.items || {}).meross || []).find((x) => x.ext === ext);
    if (it && /MSG/i.test(it.model || '')) throw new Error('Not the garage opener — that would open the door');
    const c = this.cfg().meross, ip = (c.ips || {})[ext]; if (!ip) throw new Error('This Meross device wasn’t found on your Wi-Fi');
    let on = 1; try { const j = await this.merLocal(ip, ext, 'GET', 'Appliance.System.All', {}); const tx = (((j.payload || {}).all || {}).digest || {}).togglex; on = Array.isArray(tx) ? (tx[0] || {}).onoff : (tx || {}).onoff; if (on == null) on = 1; } catch (e) { /* assume on */ }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (const v of [on ? 0 : 1, on, on ? 0 : 1, on]) { await this.merControl(ext, { on: !!v }); await wait(900); }
    return { ok: true };
  }
  async merControl(uuid, patch) {
    const c = this.cfg().meross, ip = (c.ips || {})[uuid]; if (!ip) throw new Error('This Meross device wasn’t found on your Wi-Fi');
    if ('level' in patch && patch.on !== false) { try { await this.merLocal(ip, uuid, 'SET', 'Appliance.Control.Light', { light: { channel: 0, capacity: 4, luminance: Math.max(1, Math.min(100, Math.round(+patch.level))) } }); } catch (e) { /* not a dimmer */ } }
    if ('on' in patch || 'level' in patch) {
      const on = patch.on !== false ? 1 : 0;
      try { await this.merLocal(ip, uuid, 'SET', 'Appliance.Control.ToggleX', { togglex: { channel: 0, onoff: on } }); }
      catch (e) { await this.merLocal(ip, uuid, 'SET', 'Appliance.Control.Toggle', { toggle: { onoff: on } }); }
    }
  }
  // ---------- Leviton (My Leviton app login, the same one the app uses) ----------
  async levLogin(email, password) {
    const r = await fetch('https://my.leviton.com/api/Person/login?include=user', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: String(email || '').trim(), password: String(password || ''), clientId: 'levdb-echo-proto', registeredVia: 'myLeviton' }), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({})); if (!r.ok || !j.id) throw new Error((j.error && j.error.message) || 'My Leviton didn’t accept that email and password'); return j;
  }
  async lev(method, p, body, again) {
    const c = this.cfg().leviton;
    const r = await fetch('https://my.leviton.com/api' + p, { method, headers: { 'Content-Type': 'application/json', authorization: c.token }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    if ((r.status === 401 || r.status === 403) && !again) { const t = await this.levLogin(c.email, c.password); this.save({ leviton: Object.assign({}, c, { token: t.id, user: t.userId }) }); return this.lev(method, p, body, true); }
    if (!r.ok && r.status !== 204) throw new Error('My Leviton said ' + r.status);
    const tx = await r.text(); return tx ? JSON.parse(tx) : null;
  }
  async levSwitches() {
    const c = this.cfg().leviton, perms = await this.lev('GET', '/Person/' + c.user + '/residentialPermissions'), homes = new Set();
    for (const p of perms || []) {
      if (p.residenceId) homes.add(p.residenceId);
      if (p.residentialAccountId) (await this.lev('GET', '/ResidentialAccounts/' + p.residentialAccountId + '/residences') || []).forEach((h) => homes.add(h.id));
    }
    let out = []; for (const h of homes) out = out.concat(await this.lev('GET', '/Residences/' + h + '/iotSwitches') || []);
    return out;
  }

  // LIFX extras Alexa can't do: effects and scenes
  async lifxEffect(id, fx, color) {
    const m = this.map('lifx')[id]; if (!m) throw new Error('Not a linked LIFX light');
    const sel = '/lights/id:' + m.ext;
    if (fx === 'off') return this.lifx('POST', sel + '/effects/off', { power_off: false });
    const c = color && /^#[0-9a-f]{6}$/i.test(color) ? color : '#ff6a00';
    const body = { breathe: ['breathe', { color: c, period: 2.5, cycles: 9999, persist: false, power_on: true }], pulse: ['pulse', { color: c, period: 0.8, cycles: 9999, power_on: true }],
      flame: ['flame', { period: 5, power_on: true }], morph: ['morph', { period: 5, power_on: true }], move: ['move', { period: 2, direction: 'forward', power_on: true }], clouds: ['clouds', { period: 5, power_on: true }], sunrise: ['sunrise', { duration: 600, power_on: true }] }[fx];
    if (!body) throw new Error('Unknown effect');
    return this.lifx('POST', sel + '/effects/' + body[0], body[1]);
  }
  async lifxScenes() { if (!this.linked('lifx')) return []; return (await this.lifx('GET', '/scenes')).map((s) => ({ id: s.uuid, name: s.name })); }
  async lifxScene(uuid) { return this.lifx('PUT', '/scenes/scene_id:' + encodeURIComponent(uuid) + '/activate', { duration: 1 }); }
}
module.exports = Brands;
