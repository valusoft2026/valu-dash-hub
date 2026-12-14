'use strict';
// Brands controlled straight over your Wi-Fi — no cloud, no Alexa:
//   Philips Hue (bridge: press its button once), Shelly (plugs, relays, dimmers), Nanoleaf (hold power 5 s once),
//   WiZ (bulbs — nothing to set up). Found by looking around your network.
const os = require('os');
const dgram = require('dgram');

const subnets = () => {
  const out = new Set();
  Object.values(os.networkInterfaces()).flat().forEach((n) => { if (n && n.family === 'IPv4' && !n.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(n.address) && !/^172\.(1[7-9]|2\d)\./.test(n.address)) out.add(n.address.split('.').slice(0, 3).join('.')); });
  return [...out];
};
const j = async (url, opt, ms) => { const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(ms || 2500) }, opt || {})); const t = await r.text(); let v = null; try { v = JSON.parse(t); } catch (e) { /* not json */ } return { ok: r.ok, status: r.status, json: v }; };
function hsvToHex(h, s, v) { const f = (n) => { const k = (n + h / 60) % 6; return v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))); }; return '#' + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join(''); }
function hexToHsv(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return null;
  const n = parseInt(m[1], 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0; if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: mx ? d / mx : 0, r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255 };
}

class Lan {
  constructor(store, onChange) {
    this.store = store; this.onChange = onChange || (() => {});
    this.st = {}; this.found = { hue: [], nanoleaf: [] }; this.scanning = false;
    setTimeout(() => this.refresh().catch(() => {}), 8000);
    setInterval(() => this.refresh().catch(() => {}), 15000);
    setInterval(() => this.scan().catch(() => {}), 30 * 60e3);
  }
  get cfg() { return this.store.config.lan || {}; }
  save(p) { this.store.saveConfig({ lan: Object.assign({}, this.cfg, p) }); }
  status() {
    const c = this.cfg;
    return { scanning: this.scanning, lastScan: this.lastScan || 0, lastInfo: this.lastInfo || null,
      hue: { bridges: (c.hue || []).map((b) => ({ id: b.id, ip: b.ip, name: b.name })), found: this.found.hue.filter((f) => !(c.hue || []).some((b) => b.id === f.id)) },
      nanoleaf: { panels: Object.entries(c.nanoleaf || {}).map(([ip, x]) => ({ ip, name: x.name })), found: this.found.nanoleaf.filter((f) => !(c.nanoleaf || {})[f.ip]) },
      shelly: Object.values(c.shelly || {}).length, wiz: Object.values(c.wiz || {}).length };
  }

  // ---------- looking around the network ----------
  async scan() {
    if (this.scanning) return this.status();
    this.scanning = true; this.onChange(); const t0 = Date.now();
    try {
      const ips = subnets().flatMap((p) => Array.from({ length: 254 }, (_, i) => p + '.' + (i + 1)));
      const shelly = Object.assign({}, this.cfg.shelly || {}), hue = [], nl = [];
      const probe = async (ip) => {
        try { const r = await j('http://' + ip + '/shelly', null, 1200); const x = r.json; if (x && (x.type || x.gen || x.model) && (x.mac || x.id)) await this.addShelly(shelly, ip, x); } catch (e) { /* nothing */ }
        try { const r = await j('http://' + ip + '/api/0/config', null, 1200); const x = r.json; if (x && x.bridgeid) hue.push({ id: x.bridgeid, ip, name: x.name || 'Hue Bridge' }); } catch (e) { /* nothing */ }
        try { const r = await fetch('http://' + ip + ':16021/api/v1/', { signal: AbortSignal.timeout(1000) }); if (r.status === 401 || r.status === 403) nl.push({ ip, name: 'Nanoleaf' }); } catch (e) { /* nothing */ }
      };
      for (let i = 0; i < ips.length; i += 64) await Promise.all(ips.slice(i, i + 64).map(probe));
      const wiz = await this.wizFind();
      this.found.hue = hue; this.found.nanoleaf = nl;
      // known Hue bridges / Nanoleafs that moved address
      const hb = (this.cfg.hue || []).map((b) => { const f = hue.find((x) => x.id === b.id); return f ? Object.assign({}, b, { ip: f.ip }) : b; });
      this.save({ shelly, wiz: Object.assign({}, this.cfg.wiz || {}, wiz), hue: hb });
      this.lastScan = Date.now();
      this.lastInfo = { nets: subnets().map((p) => p + '.x'), checked: ips.length, ms: Date.now() - t0 };
    } finally { this.scanning = false; this.onChange(); }
    await this.refresh().catch(() => {});
    return this.status();
  }

  // ---------- Philips Hue ----------
  async huePair(id) {
    const f = this.found.hue.find((x) => x.id === id) || (this.cfg.hue || []).find((x) => x.id === id); if (!f) throw new Error('That Hue Bridge wasn’t found — tap Find first');
    const r = await j('http://' + f.ip + '/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ devicetype: 'valudash#hub' }) });
    const x = Array.isArray(r.json) ? r.json[0] : null;
    if (x && x.error && x.error.type === 101) throw new Error('Press the round button on top of the Hue Bridge, then tap Connect within 30 seconds');
    if (!x || !x.success) throw new Error('The Hue Bridge said no' + (x && x.error ? ': ' + x.error.description : ''));
    this.save({ hue: (this.cfg.hue || []).filter((b) => b.id !== id).concat([{ id, ip: f.ip, name: f.name, user: x.success.username }]) });
    await this.refresh(); return this.status();
  }
  hueForget(id) { this.save({ hue: (this.cfg.hue || []).filter((b) => b.id !== id) }); this.onChange(); }
  async hueRefresh() {
    for (const b of this.cfg.hue || []) {
      try { const r = await j('http://' + b.ip + '/api/' + b.user + '/lights'); if (!r.json || Array.isArray(r.json)) continue; this.st['hue:' + b.id] = r.json; } catch (e) { /* offline */ }
    }
  }
  hueDevices() {
    const out = [];
    for (const b of this.cfg.hue || []) {
      const L = this.st['hue:' + b.id] || {};
      Object.entries(L).forEach(([lid, l]) => {
        const s = l.state || {}, color = s.hue != null && /color/i.test(l.type || '');
        out.push({ id: 'hue:' + b.id + ':' + lid, name: l.name, type: /plug|on\/off/i.test(l.type || '') && s.bri == null ? 'plug' : 'light', maker: 'Philips Hue', model: l.productname || l.modelid, direct: 'hue', online: s.reachable !== false,
          on: !!s.on, level: s.bri != null ? Math.max(1, Math.round(s.bri / 2.54)) : undefined, rgb: color, color: color ? hsvToHex(s.hue / 65535 * 360, (s.sat || 0) / 254, 1) : undefined });
      });
    }
    return out;
  }
  async hueControl(id, p) {
    const [, bid, lid] = id.split(':'), b = (this.cfg.hue || []).find((x) => x.id === bid); if (!b) throw new Error('Hue Bridge not connected');
    const body = {};
    if ('on' in p) body.on = !!p.on;
    if (p.level != null) { body.bri = Math.max(1, Math.min(254, Math.round(p.level * 2.54))); if (p.on !== false) body.on = true; }
    if (p.color) { const c = hexToHsv(p.color); if (c) { body.hue = Math.round(c.h / 360 * 65535); body.sat = Math.round(c.s * 254); body.on = true; } }
    if (p.kelvin) { body.ct = Math.max(153, Math.min(500, Math.round(1e6 / p.kelvin))); body.on = true; }
    await j('http://' + b.ip + '/api/' + b.user + '/lights/' + lid + '/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const L = this.st['hue:' + bid] || {}; if (L[lid]) Object.assign(L[lid].state, body);
  }

  // ---------- Shelly ----------
  async addShelly(map, ip, x) {
    const mac = String(x.mac || x.id).toLowerCase().replace(/[^0-9a-f]/g, '').slice(-12), gen = x.gen || 1;
    let name = x.name || '', chans = [];
    try {
      if (gen >= 2) {
        const cfg = (await j('http://' + ip + '/rpc/Shelly.GetConfig')).json || {};
        name = name || (cfg.sys && cfg.sys.device && cfg.sys.device.name) || '';
        Object.keys(cfg).forEach((k) => { const m = /^(switch|light|cover):(\d+)$/.exec(k); if (m) chans.push({ kind: m[1], ch: +m[2], name: cfg[k].name || '' }); });
      } else {
        const st = (await j('http://' + ip + '/settings')).json || {};
        name = name || st.name || '';
        (st.relays || []).forEach((r, i) => chans.push({ kind: 'switch', ch: i, name: r.name || '' }));
        (st.lights || []).forEach((r, i) => chans.push({ kind: 'light', ch: i, name: r.name || '' }));
        (st.rollers || []).forEach((r, i) => chans.push({ kind: 'cover', ch: i, name: '' }));
      }
    } catch (e) { /* keep basics */ }
    if (!chans.length) return;
    map[mac] = { ip, gen, model: x.model || x.type || 'Shelly', name: name || ('Shelly ' + mac.slice(-4)), chans };
  }
  async shellyRefresh() {
    for (const [mac, s] of Object.entries(this.cfg.shelly || {})) {
      try {
        if (s.gen >= 2) { this.st['sh:' + mac] = (await j('http://' + s.ip + '/rpc/Shelly.GetStatus')).json; }
        else this.st['sh:' + mac] = (await j('http://' + s.ip + '/status')).json;
      } catch (e) { this.st['sh:' + mac] = null; }
    }
  }
  shellyDevices() {
    const out = [];
    for (const [mac, s] of Object.entries(this.cfg.shelly || {})) {
      const st = this.st['sh:' + mac];
      s.chans.forEach((c) => {
        const nm = c.name || (s.chans.length > 1 ? s.name + ' ' + (c.ch + 1) : s.name), d = { id: 'shelly:' + mac + ':' + c.kind + ':' + c.ch, name: nm, maker: 'Shelly', model: s.model, direct: 'shelly', online: !!st };
        if (s.gen >= 2) { const x = (st || {})[c.kind + ':' + c.ch] || {}; if (c.kind === 'cover') Object.assign(d, { type: 'blind', level: x.current_pos, on: (x.current_pos || 0) > 0 }); else Object.assign(d, { type: c.kind === 'light' ? 'light' : 'plug', on: !!x.output, level: x.brightness }); }
        else { const x = c.kind === 'light' ? ((st || {}).lights || [])[c.ch] || {} : c.kind === 'cover' ? ((st || {}).rollers || [])[c.ch] || {} : ((st || {}).relays || [])[c.ch] || {}; if (c.kind === 'cover') Object.assign(d, { type: 'blind', level: x.current_pos, on: (x.current_pos || 0) > 0 }); else Object.assign(d, { type: c.kind === 'light' ? 'light' : 'plug', on: !!x.ison, level: x.brightness }); }
        out.push(d);
      });
    }
    return out;
  }
  async shellyControl(id, p) {
    const [, mac, kind, ch] = id.split(':'), s = (this.cfg.shelly || {})[mac]; if (!s) throw new Error('That Shelly isn’t known');
    const base = 'http://' + s.ip;
    if (kind === 'cover') { const pos = p.level != null ? Math.round(p.level) : p.on ? 100 : 0; await j(s.gen >= 2 ? base + '/rpc/Cover.GoToPosition?id=' + ch + '&pos=' + pos : base + '/roller/' + ch + '?go=to_pos&roller_pos=' + pos); return; }
    if (s.gen >= 2) {
      if (kind === 'light') await j(base + '/rpc/Light.Set?id=' + ch + (p.on != null ? '&on=' + !!p.on : '&on=true') + (p.level != null ? '&brightness=' + Math.round(p.level) : ''));
      else await j(base + '/rpc/Switch.Set?id=' + ch + '&on=' + (p.on !== false));
    } else {
      if (kind === 'light') await j(base + '/light/' + ch + '?turn=' + (p.on === false ? 'off' : 'on') + (p.level != null ? '&brightness=' + Math.round(p.level) : ''));
      else await j(base + '/relay/' + ch + '?turn=' + (p.on === false ? 'off' : 'on'));
    }
  }

  // ---------- Nanoleaf ----------
  async nlPair(ip) {
    if (!this.found.nanoleaf.some((f) => f.ip === ip) && !(this.cfg.nanoleaf || {})[ip]) throw new Error('That Nanoleaf wasn’t found — tap Find first');
    const r = await fetch('http://' + ip + ':16021/api/v1/new', { method: 'POST', signal: AbortSignal.timeout(4000) }).catch(() => null);
    if (!r || r.status === 403) throw new Error('Hold the Nanoleaf’s power button for 5–7 seconds until the lights flash, then tap Connect within 30 seconds');
    const x = await r.json().catch(() => ({})); if (!x.auth_token) throw new Error('Nanoleaf didn’t give a key');
    let name = 'Nanoleaf'; try { name = ((await j('http://' + ip + ':16021/api/v1/' + x.auth_token + '/')).json || {}).name || name; } catch (e) { /* default */ }
    this.save({ nanoleaf: Object.assign({}, this.cfg.nanoleaf || {}, { [ip]: { token: x.auth_token, name } }) });
    await this.refresh(); return this.status();
  }
  nlForget(ip) { const n = Object.assign({}, this.cfg.nanoleaf || {}); delete n[ip]; this.save({ nanoleaf: n }); this.onChange(); }
  async nlRefresh() { for (const [ip, x] of Object.entries(this.cfg.nanoleaf || {})) { try { this.st['nl:' + ip] = (await j('http://' + ip + ':16021/api/v1/' + x.token + '/')).json; } catch (e) { this.st['nl:' + ip] = null; } } }
  nlDevices() {
    return Object.entries(this.cfg.nanoleaf || {}).map(([ip, x]) => {
      const s = ((this.st['nl:' + ip] || {}).state) || {};
      return { id: 'nl:' + ip, name: (this.st['nl:' + ip] || {}).name || x.name, type: 'light', rgb: true, maker: 'Nanoleaf', model: (this.st['nl:' + ip] || {}).model, direct: 'nanoleaf', online: !!this.st['nl:' + ip],
        on: !!(s.on && s.on.value), level: s.brightness ? s.brightness.value : undefined, color: s.hue ? hsvToHex(s.hue.value, (s.sat ? s.sat.value : 0) / 100, 1) : undefined };
    });
  }
  async nlControl(id, p) {
    const ip = id.slice(3), x = (this.cfg.nanoleaf || {})[ip]; if (!x) throw new Error('Nanoleaf not connected');
    const body = {};
    if ('on' in p) body.on = { value: !!p.on };
    if (p.level != null) { body.brightness = { value: Math.round(p.level) }; if (p.on !== false) body.on = { value: true }; }
    if (p.color) { const c = hexToHsv(p.color); if (c) { body.hue = { value: Math.round(c.h) }; body.sat = { value: Math.round(c.s * 100) }; body.on = { value: true }; } }
    if (p.kelvin) { body.ct = { value: Math.max(1200, Math.min(6500, Math.round(p.kelvin))) }; body.on = { value: true }; }
    await fetch('http://' + ip + ':16021/api/v1/' + x.token + '/state', { method: 'PUT', body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  }

  // ---------- WiZ ----------
  wizSend(ip, msg, wait) {
    return new Promise((res) => {
      const s = dgram.createSocket('udp4'), got = {};
      s.on('message', (b, r) => { try { const x = JSON.parse(b.toString()); got[r.address] = x; } catch (e) { /* not json */ } });
      s.bind(() => { try { s.setBroadcast(true); } catch (e) { /* ok */ } s.send(Buffer.from(JSON.stringify(msg)), 38899, ip); });
      setTimeout(() => { try { s.close(); } catch (e) { /* closed */ } res(got); }, wait || 1500);
    });
  }
  async wizFind() {
    const got = {};
    for (const p of subnets()) Object.assign(got, await this.wizSend(p + '.255', { method: 'getPilot', params: {} }, 2000));
    const out = {};
    Object.entries(got).forEach(([ip, x]) => { const r = x.result || {}; if (r.mac) out[r.mac] = { ip, name: ((this.cfg.wiz || {})[r.mac] || {}).name || 'WiZ light ' + r.mac.slice(-4).toUpperCase() }; });
    return out;
  }
  async wizRefresh() {
    const W = this.cfg.wiz || {}; if (!Object.keys(W).length) return;
    for (const p of subnets()) { const got = await this.wizSend(p + '.255', { method: 'getPilot', params: {} }, 1200); Object.values(got).forEach((x) => { const r = x.result || {}; if (r.mac && W[r.mac]) this.st['wiz:' + r.mac] = r; }); }
  }
  wizDevices() {
    return Object.entries(this.cfg.wiz || {}).map(([mac, x]) => { const r = this.st['wiz:' + mac];
      return { id: 'wiz:' + mac, name: x.name, type: 'light', rgb: true, maker: 'WiZ', direct: 'wiz', online: !!r, on: !!(r && r.state), level: r && r.dimming, color: r && r.r != null ? '#' + [r.r, r.g, r.b].map((v) => (v || 0).toString(16).padStart(2, '0')).join('') : undefined }; });
  }
  async wizControl(id, p) {
    const mac = id.slice(4), x = (this.cfg.wiz || {})[mac]; if (!x) throw new Error('That WiZ light isn’t known');
    const params = {};
    if ('on' in p) params.state = !!p.on;
    if (p.level != null) { params.dimming = Math.max(10, Math.min(100, Math.round(p.level))); params.state = true; }
    if (p.color) { const c = hexToHsv(p.color); if (c) Object.assign(params, { r: c.r, g: c.g, b: c.b, state: true }); }
    if (p.kelvin) Object.assign(params, { temp: Math.max(2200, Math.min(6500, Math.round(p.kelvin))), state: true });
    await this.wizSend(x.ip, { method: 'setPilot', params }, 300);
    this.st['wiz:' + mac] = Object.assign({}, this.st['wiz:' + mac] || {}, params);
  }

  // ---------- everything ----------
  async refresh() {
    const before = JSON.stringify(this.devices());
    await Promise.all([this.hueRefresh(), this.shellyRefresh(), this.nlRefresh(), this.wizRefresh()].map((p) => p.catch(() => {})));
    if (JSON.stringify(this.devices()) !== before) this.onChange();
  }
  devices() { return [].concat(this.hueDevices(), this.shellyDevices(), this.nlDevices(), this.wizDevices()); }
  handles(id) { return /^(hue|shelly|nl|wiz):/.test(String(id)); }
  async control(id, p) {
    id = String(id);
    if (id.startsWith('hue:')) await this.hueControl(id, p);
    else if (id.startsWith('shelly:')) await this.shellyControl(id, p);
    else if (id.startsWith('nl:')) await this.nlControl(id, p);
    else if (id.startsWith('wiz:')) await this.wizControl(id, p);
    setTimeout(() => this.refresh().catch(() => {}), 1200);
  }
  rename(id, name) {
    id = String(id); name = String(name || '').slice(0, 50);
    if (id.startsWith('wiz:')) { const w = Object.assign({}, this.cfg.wiz || {}); if (w[id.slice(4)]) { w[id.slice(4)] = Object.assign({}, w[id.slice(4)], { name }); this.save({ wiz: w }); } }
    this.onChange();
  }
}
module.exports = Lan;
