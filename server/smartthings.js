// Samsung SmartThings: washer, dryer, fridge, dishwasher, oven, robot vacuum, AC.
// Two ways in:
//  - Lasting: your own SmartThings "OAuth-In" app (made once with the SmartThings CLI). Signs in with Samsung,
//    then refreshes itself (Samsung's sign-in lasts 24 h; the refresh keeps it going).
//  - Quick try: a Personal Access Token from account.smartthings.com/tokens (Samsung stops those after 24 h).
const API = 'https://api.smartthings.com/v1';
const AUTH = 'https://api.smartthings.com/oauth/authorize';
const TOKEN = 'https://auth-global.api.smartthings.com/oauth/token';
const SCOPE = 'r:devices:* x:devices:* r:locations:*';

const APPL = [
  ['washer', /washer/i, ['washerOperatingState', 'samsungce.washerOperatingState']],
  ['dryer', /dryer/i, ['dryerOperatingState', 'samsungce.dryerOperatingState']],
  ['fridge', /refrigerator|fridge|kimchi/i, ['refrigeration', 'samsungce.fridgeVacationMode']],
  ['dishwasher', /dishwasher/i, ['dishwasherOperatingState', 'samsungce.dishwasherOperatingState']],
  ['oven', /oven|range|cooktop/i, ['ovenOperatingState', 'samsungce.ovenOperatingState']],
  ['microwave', /microwave/i, []],
  ['vacuum', /robotcleaner|vacuum/i, ['robotCleanerMovement']],
  ['ac', /airconditioner/i, ['airConditionerMode']],
];
const ZONE_NAME = { cooler: 'Fridge', freezer: 'Freezer', onedoor: 'Fridge', cvroom: 'Flex zone' };
const nice = (s) => String(s || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

class SmartThings {
  constructor(store) { this.store = store; this.list = []; this.st = {}; this.health = {}; this.onChange = null; this.timer = null; }
  cfg() { return this.store.config.smartthings || {}; }
  save(p) { this.store.saveConfig({ smartthings: Object.assign({}, this.cfg(), p) }); }
  connected() { const c = this.cfg(); return !!(c.refresh || (c.pat && (!c.patAt || Date.now() - c.patAt < 864e5))); }
  status() {
    const c = this.cfg();
    return { hasClient: !!(c.clientId && c.clientSecret), connected: this.connected(), mode: c.refresh ? 'oauth' : c.pat ? 'token' : null,
      tokenEnds: c.pat && !c.refresh && c.patAt ? c.patAt + 864e5 : null, error: this.error || null,
      devices: this.list.map((d) => ({ id: 'st-' + d.deviceId, name: d.label || d.name, kind: this.kindOf(d), shown: !!this.kindOf(d) || (c.extra || []).indexOf(d.deviceId) >= 0 })) };
  }
  setClient(b) {
    const id = String(b.clientId || '').trim(), sec = String(b.clientSecret || '').trim();
    if (!/^[0-9a-f-]{30,}$/i.test(id)) throw new Error('The OAuth Client Id looks like 1a2b3c4d-… — copy it again from the CLI');
    if (sec.length < 20) throw new Error('Paste the OAuth Client Secret too');
    this.save({ clientId: id, clientSecret: sec }); return { ok: true };
  }
  authUrl(back) {
    const c = this.cfg(); if (!c.clientId) throw new Error('Add your SmartThings Client Id first');
    if (!/^https:\/\/[^/]+\/api\/st\/callback$/.test(back || '')) throw new Error('Open Valu Dash at its https address (like https://home.example.com) to sign in with Samsung');
    const state = require('crypto').randomBytes(12).toString('hex');
    this.save({ redir: back, state });
    return { url: AUTH + '?' + new URLSearchParams({ client_id: c.clientId, response_type: 'code', redirect_uri: back, scope: SCOPE, state }) };
  }
  async token(body) {
    const c = this.cfg();
    const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(c.clientId + ':' + c.clientSecret).toString('base64') },
      body: new URLSearchParams(Object.assign({ client_id: c.clientId }, body)), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error === 'invalid_grant' ? 'Samsung says that sign-in has run out — sign in with Samsung again' : 'Samsung: ' + (j.error_description || j.error || r.status));
    this.access = j.access_token; this.exp = Date.now() + ((j.expires_in || 86400) - 120) * 1000;
    if (j.refresh_token) this.save({ refresh: j.refresh_token });   // Samsung hands out a new one every time — keep the newest
    return j;
  }
  async finish(code) {
    if (!code) throw new Error('Samsung didn’t send a sign-in code — try again');
    await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.cfg().redir });
    this.save({ pat: null, patAt: null });
    await this.refresh(true); return this.status();
  }
  async usePat(t) {
    t = String(t || '').trim();
    if (!/^[0-9a-f-]{30,}$/i.test(t)) throw new Error('That doesn’t look like a SmartThings token — it looks like 1a2b3c4d-…');
    const r = await fetch(API + '/devices', { headers: { Authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(15000) });
    if (r.status === 401 || r.status === 403) throw new Error('Samsung didn’t accept that token — make a new one and tick Devices (all)');
    if (!r.ok) throw new Error('SmartThings said ' + r.status);
    this.save({ pat: t, patAt: Date.now() });
    await this.refresh(true); return this.status();
  }
  // Easy setup: with one Personal Access Token (Apps + Devices + Locations ticked), Valu Dash registers its own
  // OAuth-In app with Samsung (what the CLI's apps:create does), keeps the token for right now, then signs in for good.
  async easySetup(pat, back) {
    pat = String(pat || '').trim();
    if (!/^[0-9a-f-]{30,}$/i.test(pat)) throw new Error('That doesn’t look like a SmartThings token — it looks like 1a2b3c4d-…');
    if (!/^https:\/\/[^/]+\/api\/st\/callback$/.test(back || '')) throw new Error('Open Valu Dash at its https address (like https://home.example.com) to set up Samsung');
    const body = { appName: 'valu-dash-' + require('crypto').randomBytes(4).toString('hex'), displayName: 'Valu Dash', description: 'Valu Dash home hub', appType: 'API_ONLY', classifications: ['CONNECTED_SERVICE'], singleInstance: true, principalType: 'LOCATION',
      apiOnly: { targetUrl: '' }, oauth: { clientName: 'Valu Dash', scope: SCOPE.split(' '), redirectUris: [back] } };
    const r = await fetch(API + '/apps', { method: 'POST', headers: { Authorization: 'Bearer ' + pat, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const why = (j.error && (j.error.message || (j.error.details && j.error.details[0] && j.error.details[0].message))) || ('HTTP ' + r.status);
      // Samsung wouldn't let this token make the app (often: Apps not ticked, or an account that can't make OAuth apps).
      // If the token can still read devices, connect with it now so you're not stuck, and say why the lasting sign-in didn't happen.
      const t2 = await fetch(API + '/devices', { headers: { Authorization: 'Bearer ' + pat, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }).catch(() => null);
      if (t2 && t2.ok) {
        this.save({ pat, patAt: Date.now() }); this.refresh(true).catch(() => {});
        return { connected: true, temporary: true, note: 'Connected for 24 hours. Samsung wouldn’t let that token set up the lasting sign-in (' + why + '). Make a new token with Apps, Devices and Locations all ticked and press Set up & sign in again.' };
      }
      if (r.status === 401 || (t2 && t2.status === 401)) throw new Error('Samsung doesn’t recognise that token (' + why + '). Tokens stop after 24 hours — make a new one and paste it right away.');
      if (r.status === 403 || (t2 && t2.status === 403)) throw new Error('Samsung says this token isn’t allowed to do that (403). Make a new token and tick every box under Apps, Devices and Locations — all of them, not just the first.');
      throw new Error('Samsung: ' + why);
    }
    const id = j.oauthClientId || (j.app && j.app.oauthClientId), sec = j.oauthClientSecret || (j.app && j.app.oauthClientSecret);
    if (!id || !sec) throw new Error('Samsung made the app but didn’t send its keys — try again');
    this.save({ clientId: id, clientSecret: sec, pat, patAt: Date.now() });
    this.refresh(true).catch(() => {});
    return this.authUrl(back);
  }
  disconnect() { this.save({ refresh: null, pat: null, patAt: null, state: null }); this.access = null; this.list = []; this.st = {}; return { ok: true }; }
  async at() {
    const c = this.cfg();
    if (c.refresh) { if (this.access && Date.now() < this.exp) return this.access; await this.token({ grant_type: 'refresh_token', refresh_token: c.refresh }); return this.access; }
    if (c.pat) { if (c.patAt && Date.now() - c.patAt > 864e5) throw new Error('Your SmartThings token ran out after 24 hours — sign in with Samsung so it stays connected'); return c.pat; }
    throw new Error('SmartThings isn’t connected');
  }
  async api(method, path, body) {
    const r = await fetch(API + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + await this.at(), Accept: 'application/json' }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { this.access = null; throw new Error('Samsung signed Valu Dash out — sign in with Samsung again'); }
    if (!r.ok) throw new Error('SmartThings: ' + ((j.error && (j.error.message || (j.error.details && j.error.details[0] && j.error.details[0].message))) || r.status));
    return j;
  }
  caps(d) { const s = new Set(); (d.components || []).forEach((c) => (c.capabilities || []).forEach((x) => s.add(x.id))); return s; }
  kindOf(d) {
    const t = String(d.ocfDeviceType || '') + ' ' + ((d.deviceTypeName || '')) + ' ' + (d.name || ''), cs = this.caps(d);
    for (const [k, re, need] of APPL) if (re.test(t) || need.some((n) => cs.has(n))) return k;
    return null;
  }
  start(onChange) { this.onChange = onChange; clearInterval(this.timer); this.refresh(true).catch(() => {}); this.timer = setInterval(() => this.refresh(false).catch(() => {}), 60e3); }
  async refresh(full) {
    if (!this.connected()) return;
    try {
      if (full || !this.list.length || !this.listAt || Date.now() - this.listAt > 30 * 60e3) { this.list = (await this.api('GET', '/devices')).items || []; this.listAt = Date.now(); }
      const extra = this.cfg().extra || [], mine = this.list.filter((d) => this.kindOf(d) || extra.indexOf(d.deviceId) >= 0);
      let changed = false;
      await Promise.all(mine.map(async (d) => {
        const [s, h] = await Promise.all([this.api('GET', '/devices/' + d.deviceId + '/status').catch(() => null), this.api('GET', '/devices/' + d.deviceId + '/health').catch(() => null)]);
        const key = JSON.stringify([s, h && h.state]);
        if (key !== this.st[d.deviceId + '#k']) changed = true;
        if (s) this.st[d.deviceId] = s; this.st[d.deviceId + '#k'] = key;
        if (h) this.health[d.deviceId] = h.state;
      }));
      if (this.error) changed = true;
      this.error = null;
      if (changed && this.onChange) this.onChange();
    } catch (e) { if (this.error !== e.message && this.onChange) { this.error = e.message; this.onChange(); } this.error = e.message; }
  }
  handles(id) { return String(id).startsWith('st-') && this.list.some((d) => 'st-' + d.deviceId === id); }
  // Shown with the rest of the devices
  devices() {
    if (!this.connected()) return [];
    const extra = this.cfg().extra || [];
    return this.list.filter((d) => this.kindOf(d) || extra.indexOf(d.deviceId) >= 0).map((d) => {
      const kind = this.kindOf(d) || 'other', s = (this.st[d.deviceId] || {}).components || {}, m = s.main || {};
      const v = (comp, cap, attr) => { const c = (s[comp] || {})[cap]; return c && c[attr] ? c[attr].value : undefined; };
      const mv = (cap, attr) => v('main', cap, attr);
      const a = { remote: String(mv('remoteControlStatus', 'remoteControlEnabled')) === 'true' };
      const opCap = { washer: 'washerOperatingState', dryer: 'dryerOperatingState', dishwasher: 'dishwasherOperatingState', oven: 'ovenOperatingState' }[kind];
      let running = mv('switch', 'switch') === 'on';
      if (opCap) {
        const ms = mv(opCap, 'machineState'), ce = mv('samsungce.' + opCap, 'operatingState'), job = mv(opCap, kind + 'JobState') || mv('samsungce.' + opCap, kind + 'JobState');
        const done = mv(opCap, 'completionTime'), rem = mv('samsungce.' + opCap, 'remainingTime');
        running = ms === 'run' || ce === 'running';
        a.machine = ms === 'run' || ce === 'running' ? 'run' : ms === 'pause' || ce === 'paused' ? 'pause' : 'stop';
        a.phase = job && !/^(none|finish|finished)$/.test(job) ? nice(job) : null;
        a.finished = /^(finish|finished)$/.test(job || '');
        let left = rem != null ? Math.round(+rem) : null;
        if (left == null && done && running) left = Math.max(0, Math.round((Date.parse(done) - Date.now()) / 60e3));
        a.left = running ? left : null; a.doneAt = running && done ? Date.parse(done) : null;
        const pr = mv('samsungce.' + opCap, 'progress'); if (pr != null) a.progress = +pr;
        if (kind === 'oven') { a.set = mv('ovenSetpoint', 'ovenSetpoint'); }
      }
      if (kind === 'fridge') {
        a.door = mv('contactSensor', 'contact') || null;
        a.zones = Object.keys(s).filter((k) => k !== 'main' && s[k].temperatureMeasurement).map((k) => {
          const t = v(k, 'temperatureMeasurement', 'temperature'), sp = (s[k].thermostatCoolingSetpoint || {}).coolingSetpoint || {}, tm = (s[k].temperatureMeasurement || {}).temperature || {};
          const dr = v(k, 'contactSensor', 'contact'); if (dr === 'open') a.door = 'open';
          return { k, n: ZONE_NAME[k] || nice(k), t: t != null ? Math.round(+t) : null, set: sp.value != null ? Math.round(+sp.value) : null, u: sp.unit || tm.unit || 'F', door: dr || null };
        }).sort((x, y) => (x.k === 'cooler' ? -1 : 0) - (y.k === 'cooler' ? -1 : 0));
        a.rapidCool = mv('refrigeration', 'rapidCooling') === 'on'; a.rapidFreeze = mv('refrigeration', 'rapidFreezing') === 'on';
        a.ice = v('icemaker', 'switch', 'switch') || null;
        running = a.door === 'open';
      }
      if (kind === 'vacuum') { const mv2 = mv('robotCleanerMovement', 'robotCleanerMovement'); a.phase = mv2 ? nice(mv2) : null; a.battery = mv('battery', 'battery'); running = /cleaning|homing/.test(mv2 || ''); a.machine = running ? 'run' : 'stop'; a.remote = true; }
      if (kind === 'ac') { a.mode = mv('airConditionerMode', 'airConditionerMode'); a.temp = mv('temperatureMeasurement', 'temperature'); a.set = mv('thermostatCoolingSetpoint', 'coolingSetpoint'); }
      const pw = mv('powerConsumptionReport', 'powerConsumption'); if (pw && pw.power != null) a.watts = Math.round(pw.power);
      return { id: 'st-' + d.deviceId, name: d.label || d.name, type: 'appliance', kind, maker: 'Samsung', model: d.name && d.name !== d.label ? d.name : (d.deviceTypeName || ''), direct: 'st',
        online: this.health[d.deviceId] ? this.health[d.deviceId] === 'ONLINE' : true, on: !!running, appl: a, hasSwitch: this.caps(d).has('switch') };
    });
  }
  async cmd(id, component, capability, command, args) {
    const did = String(id).replace(/^st-/, '');
    await this.api('POST', '/devices/' + did + '/commands', { commands: [{ component: component || 'main', capability, command, arguments: args || [] }] });
    setTimeout(() => this.refresh(false), 2500); setTimeout(() => this.refresh(false), 9000);
  }
  async control(id, p) {
    const dv = this.devices().find((x) => x.id === id); if (!dv) throw new Error('Unknown Samsung device');
    const op = { washer: 'washerOperatingState', dryer: 'dryerOperatingState', dishwasher: 'dishwasherOperatingState', oven: 'ovenOperatingState' }[dv.kind];
    if (p.machine) {
      if (dv.kind === 'vacuum') return this.cmd(id, 'main', 'robotCleanerMovement', 'setRobotCleanerMovement', [p.machine === 'run' ? 'cleaning' : 'homing']);
      if (!op) throw new Error('This one can’t be started from here');
      if (!dv.appl.remote && p.machine === 'run') throw new Error('Press Remote Control (Smart Control) on the ' + dv.kind + ' first — Samsung only lets apps start it then');
      return this.cmd(id, 'main', op, 'setMachineState', [p.machine]);
    }
    if (p.zone && p.setpoint != null) return this.cmd(id, p.zone, 'thermostatCoolingSetpoint', 'setCoolingSetpoint', [+p.setpoint]);
    if ('rapidCool' in p) return this.cmd(id, 'main', 'refrigeration', 'setRapidCooling', [p.rapidCool ? 'on' : 'off']);
    if ('rapidFreeze' in p) return this.cmd(id, 'main', 'refrigeration', 'setRapidFreezing', [p.rapidFreeze ? 'on' : 'off']);
    if ('ice' in p) return this.cmd(id, 'icemaker', 'switch', p.ice ? 'on' : 'off');
    if (p.setpoint != null && dv.kind === 'ac') return this.cmd(id, 'main', 'thermostatCoolingSetpoint', 'setCoolingSetpoint', [+p.setpoint]);
    if ('on' in p) return this.cmd(id, 'main', 'switch', p.on ? 'on' : 'off');
    throw new Error('Nothing to change');
  }
}
module.exports = SmartThings;
