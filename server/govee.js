'use strict';
// Govee lights on your own Wi-Fi ("LAN Control" in the Govee Home app). Commands go straight to the light —
// instant, instead of Valu Dash → Amazon → Govee's cloud → light, which can take 30 seconds.
const dgram = require('dgram');

const SCAN_ADDR = '239.255.255.250', SCAN_PORT = 4001, LISTEN_PORT = 4002, CMD_PORT = 4003;

class Govee {
  constructor(store) {
    this.store = store;
    this.found = new Map();      // mac -> { ip, mac, sku, seen, state }
    this.sock = null;
  }
  map() { return this.store.config.goveeMap || {}; }          // Valu Dash device id -> Govee MAC
  start() {
    if (this.sock) return;
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('error', (e) => { console.log('[govee] network:', e.message); try { s.close(); } catch (x) { /* */ } this.sock = null; });
    s.on('message', (buf, rinfo) => this.onMsg(buf, rinfo));
    s.bind(LISTEN_PORT, () => { try { s.addMembership(SCAN_ADDR); } catch (e) { /* some networks refuse; scan still works */ } this.scan(); });
    this.sock = s;
    this.scanT = setInterval(() => this.scan(), 60000);
    this.pollT = setInterval(() => this.pollAll(), 8000);
  }
  stop() { clearInterval(this.scanT); clearInterval(this.pollT); if (this.sock) try { this.sock.close(); } catch (e) { /* */ } this.sock = null; }
  send(ip, port, msg) { if (!this.sock) return; const b = Buffer.from(JSON.stringify({ msg })); this.sock.send(b, port, ip); }
  scan() { this.send(SCAN_ADDR, SCAN_PORT, { cmd: 'scan', data: { account_topic: 'reserve' } }); }
  onMsg(buf, rinfo) {
    let j; try { j = JSON.parse(String(buf)); } catch (e) { return; }
    const m = j && j.msg; if (!m) return;
    if (m.cmd === 'scan' && m.data) {
      const mac = String(m.data.device || ''), d = this.found.get(mac) || {};
      this.found.set(mac, Object.assign(d, { ip: m.data.ip || rinfo.address, mac, sku: m.data.sku || '', seen: Date.now() }));
    } else if (m.cmd === 'devStatus' && m.data) {
      const d = [...this.found.values()].find((x) => x.ip === rinfo.address); if (!d) return;
      const cl = m.data.color, k = +m.data.colorTemInKelvin || 0;
      d.state = { on: m.data.onOff === 1, level: m.data.brightness, color: cl && (cl.r || cl.g || cl.b) ? '#' + [cl.r, cl.g, cl.b].map((x) => (+x || 0).toString(16).padStart(2, '0')).join('') : undefined, kelvin: k || undefined, colorMode: k ? 'ct' : cl ? 'rgb' : undefined };
      d.stateAt = Date.now();
      if (this.onState) this.onState(d);
    }
  }
  list() {
    const back = {}; Object.entries(this.map()).forEach(([id, mac]) => { back[mac] = id; });
    return [...this.found.values()].sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true })).map((d) => ({ mac: d.mac, ip: d.ip, sku: d.sku, device: back[d.mac] || '', on: d.state ? d.state.on : null }));
  }
  dev(id) { const mac = this.map()[id]; return mac && this.found.get(mac); }
  handles(id) { return !!this.dev(id); }
  // { on, level, color:'#rrggbb' } -> light
  control(id, patch) {
    const d = this.dev(id); if (!d) throw new Error('That Govee light isn’t on your Wi-Fi right now');
    if ('level' in patch && patch.on !== false) { this.send(d.ip, CMD_PORT, { cmd: 'turn', data: { value: 1 } }); this.send(d.ip, CMD_PORT, { cmd: 'brightness', data: { value: Math.max(1, Math.min(100, Math.round(+patch.level))) } }); }
    else if ('on' in patch) this.send(d.ip, CMD_PORT, { cmd: 'turn', data: { value: patch.on ? 1 : 0 } });
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) {
      const n = parseInt(patch.color.slice(1), 16);
      this.send(d.ip, CMD_PORT, { cmd: 'colorwc', data: { color: { r: n >> 16, g: (n >> 8) & 255, b: n & 255 }, colorTemInKelvin: 0 } });
    }
    if (patch.kelvin) this.send(d.ip, CMD_PORT, { cmd: 'colorwc', data: { color: { r: 255, g: 255, b: 255 }, colorTemInKelvin: Math.max(2000, Math.min(9000, Math.round(+patch.kelvin))) } });
    d.state = Object.assign(d.state || {}, patch.on != null ? { on: !!patch.on } : {}, patch.level != null ? { level: patch.level, on: true } : {});
    setTimeout(() => this.send(d.ip, CMD_PORT, { cmd: 'devStatus', data: {} }), 700);
  }
  blink(mac) {
    const d = this.found.get(mac); if (!d) throw new Error('Light not found');
    const was = d.state ? d.state.on : true;
    [0, 700, 1400, 2100].forEach((t, i) => setTimeout(() => this.send(d.ip, CMD_PORT, { cmd: 'turn', data: { value: i % 2 ? 1 : 0 } }), t));
    setTimeout(() => this.send(d.ip, CMD_PORT, { cmd: 'turn', data: { value: was ? 1 : 0 } }), 2800);
  }
  setMap(mac, id) {
    const m = Object.assign({}, this.map());
    Object.keys(m).forEach((k) => { if (m[k] === mac || k === id) delete m[k]; });
    if (id) m[id] = mac;
    this.store.saveConfig({ goveeMap: m });
  }
  pollAll() { Object.values(this.map()).forEach((mac) => { const d = this.found.get(mac); if (d) this.send(d.ip, CMD_PORT, { cmd: 'devStatus', data: {} }); }); }
}
// ---------- Govee account (official Govee API key, free from the Govee Home app) ----------
// Lists every Govee device with its real model number (SKU) and controls it directly through Govee —
// about a second, instead of the long trip through Amazon.
const GAPI = 'https://openapi.api.govee.com/router/api/v1';
Govee.prototype.key = function () { return this.store.config.goveeKey || ''; };
Govee.prototype.api = async function (method, p, body) {
  const r = await fetch(GAPI + p, { method, headers: { 'Govee-API-Key': this.key(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.code && j.code !== 200)) throw new Error(j.message || j.msg || ('Govee said ' + r.status));
  return j;
};
Govee.prototype.cloudSetKey = async function (key, devices) {
  this.store.saveConfig({ goveeKey: String(key || '').trim() });
  if (!this.key()) { this.store.saveConfig({ goveeCloud: {} }); return { devices: 0 }; }
  return this.cloudSync(devices);
};
// Match Govee devices to Valu Dash devices by name (Alexa uses the names from the Govee app).
Govee.prototype.cloudSync = async function (devices) {
  const j = await this.api('GET', '/user/devices');
  const list = j.data || [], norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const map = {};
  // names often differ a little ("Basement LED 2" in Govee, "basement office LED 2" in Alexa): exact name first, then every word of
  // the Govee name found in the device's name (numbers must match), and only when exactly one device fits (0.7.116)
  const words = (x) => String(x || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const cands = (devices || []).filter((x) => !/^(echo|camera|lock|thermostat)$/.test(x.type || '') && !/^(grp|seq|gv):/.test(x.id));
  const fuzzy = (gn) => { const gw = words(gn); if (!gw.length) return null; const hits = cands.filter((x) => { const dw = words(x.name).concat(words(x.altName)); return gw.every((w) => dw.includes(w)) && dw.filter((w) => /^\d+$/.test(w)).every((n) => gw.includes(n)); }); return hits.length === 1 ? hits[0] : null; };
  list.forEach((g) => { const d = cands.find((x) => norm(x.name) === norm(g.deviceName) && /govee/i.test(x.maker || '')) || cands.find((x) => norm(x.name) === norm(g.deviceName)) || fuzzy(g.deviceName); if (d && !map[d.id]) map[d.id] = { sku: g.sku, device: g.device, name: g.deviceName }; });
  // 0.7.229: keep earlier matches. The check 2 minutes after the hub starts (and every 6 hours) ran while Alexa's list wasn't
  // loaded yet, so Curtain / Icicle / Permanent Lights lost their match and the Christmas sequence failed with "That light isn't
  // matched to your Govee account". A match is only dropped when its Govee device is gone or now belongs to another device.
  const prev = this.store.config.goveeCloud || {}, ids = new Set((devices || []).map((x) => x.id));
  Object.entries(prev).forEach(([id, m]) => {
    if (m.own || /^gv:/.test(id) || map[id] || !list.some((g) => g.device === m.device)) return;
    if (Object.entries(map).some(([oid, x]) => x.device === m.device && oid !== id && ids.has(oid))) return;
    const g = list.find((x) => x.device === m.device); map[id] = { sku: g.sku, device: g.device, name: g.deviceName };
  });
  // 0.7.188: a Govee device Alexa doesn't list (or that no device matched) still gets its own button, controlled through Govee only
  list.forEach((g) => { if (!Object.values(map).some((m) => m.device === g.device)) map['gv:' + g.device] = { sku: g.sku, device: g.device, name: g.deviceName, own: true, kind: /socket|plug/i.test(g.type || '') ? 'plug' : 'light' }; });
  this.store.saveConfig({ goveeCloud: map });
  this.cloudList = list.map((g) => ({ sku: g.sku, name: g.deviceName, matched: Object.values(map).some((m) => m.device === g.device && !m.own), own: Object.values(map).some((m) => m.device === g.device && m.own) }));
  return { devices: list.length, matched: Object.values(map).filter((m) => !m.own).length, own: Object.values(map).filter((m) => m.own).length, list: this.cloudList };
};
Govee.prototype.cloudHas = function (id) { return !!(this.key() && (this.store.config.goveeCloud || {})[id]); };
Govee.prototype.cloudSku = function (id) { const m = (this.store.config.goveeCloud || {})[id]; return m && m.sku; };
Govee.prototype.cloudControl = async function (id, patch) {
  const m = (this.store.config.goveeCloud || {})[id]; if (!m) throw new Error('Not a Govee account device');
  const send = (capability) => this.api('POST', '/device/control', { requestId: String(Date.now()), payload: { sku: m.sku, device: m.device, capability } });
  if ('level' in patch && patch.on !== false) await send({ type: 'devices.capabilities.range', instance: 'brightness', value: Math.max(1, Math.min(100, Math.round(+patch.level))) });
  else if ('on' in patch) await send({ type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: patch.on ? 1 : 0 });
  if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) await send({ type: 'devices.capabilities.color_setting', instance: 'colorRgb', value: parseInt(patch.color.slice(1), 16) });
  if (patch.kelvin) await send({ type: 'devices.capabilities.color_setting', instance: 'colorTemperatureK', value: Math.max(2000, Math.min(9000, Math.round(+patch.kelvin))) });
  if (m.own) { const o = this.ownSt || (this.ownSt = {}); o[id] = Object.assign({}, o[id], patch, { online: true, at: Date.now() }); }
};
// Govee devices only Govee knows about, as buttons (ids gv:<device>)
Govee.prototype.devices = function () {
  if (!this.key()) return [];
  const o = this.ownSt || {};
  return Object.entries(this.store.config.goveeCloud || {}).filter(([id, m]) => m.own && /^gv:/.test(id)).map(([id, m]) => {
    const st = o[id] || {};
    return { id, name: m.name || ('Govee ' + m.sku), type: m.kind === 'plug' ? 'switch' : 'light', kind: m.kind === 'plug' ? 'plug' : 'strip', maker: 'Govee', model: m.sku, direct: 'govee', online: st.online !== false, on: !!st.on, level: st.level != null ? st.level : (st.on ? 100 : 0), color: st.color || null, kelvin: st.kelvin || null };
  });
};
// Read each Govee-account light's real state from Govee itself, one light every 12 s (Govee allows 10,000
// requests a day). Amazon's copy of a Govee light's state is often minutes old or simply wrong.
Govee.prototype.cloudState = async function (id) {
  const m = (this.store.config.goveeCloud || {})[id]; if (!m) return null;
  const j = await this.api('POST', '/device/state', { requestId: String(Date.now()), payload: { sku: m.sku, device: m.device } });
  const caps = (j.payload && j.payload.capabilities) || (j.data && j.data.capabilities) || [], out = {};
  caps.forEach((c) => {
    const v = c && c.state ? c.state.value : undefined; if (v === undefined || v === '' || v === null) return;
    if (c.instance === 'powerSwitch') out.on = v === 1 || v === true;
    else if (c.instance === 'brightness' && typeof v === 'number') out.level = v;
    else if (c.instance === 'online') out.online = !!v;
    else if (c.instance === 'colorRgb' && typeof v === 'number' && v > 0) out.color = '#' + v.toString(16).padStart(6, '0');
    else if (c.instance === 'colorTemperatureK' && typeof v === 'number' && v > 0) out.kelvin = v;
    else if (/^(lightScene|diyScene|snapshot|musicMode)$/.test(c.instance) && v !== 0 && !(typeof v === 'object' && !Object.keys(v).length)) out.scene = c.instance;
  });
  // which one it's showing right now: a scene/effect, a white temperature, or a solid colour
  out.colorMode = out.scene ? 'effect' : out.kelvin ? 'ct' : out.color ? 'rgb' : undefined;
  if (!out.scene) out.scene = 'off';
  return out;
};
Govee.prototype.cloudPollStart = function (onState) {
  if (this.cloudT) return;
  let i = 0;
  this.cloudT = setInterval(() => {
    if (!this.key()) return;
    const ids = Object.keys(this.store.config.goveeCloud || {}).filter((id) => !this.handles(id)); if (!ids.length) return;
    const id = ids[i++ % ids.length], cycle = ids.length * 12000;
    this.cloudState(id).then((st) => { if (st && /^gv:/.test(id)) { const o = this.ownSt || (this.ownSt = {}); o[id] = Object.assign({}, o[id], st, { at: Date.now() }); if (this.onOwn) this.onOwn(); return; } if (st && st.on !== undefined) onState(id, st, cycle + 30000); }, (e) => { if (!this.cloudErrAt || Date.now() - this.cloudErrAt > 600000) { this.cloudErrAt = Date.now(); console.log('[govee] state check failed:', e.message); } });
  }, 12000);
};
// The scenes each light has in the Govee app ("Sunrise", "Aurora"…) plus the owner's own DIY scenes.
Govee.prototype.cloudScenes = async function (id) {
  const m = (this.store.config.goveeCloud || {})[id]; if (!m || !this.key()) return { scenes: [], linked: false };
  this.sceneCache = this.sceneCache || new Map();
  const hit = this.sceneCache.get(id); if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.out;
  const body = () => ({ requestId: String(Date.now()), payload: { sku: m.sku, device: m.device } });
  const pick = (j) => { const out = []; ((j.payload && j.payload.capabilities) || []).forEach((c) => ((c.parameters && c.parameters.options) || []).forEach((o) => { if (o && o.name != null && o.value != null) out.push({ name: String(o.name), value: o.value }); })); return out; };
  const [a, d] = await Promise.all([this.api('POST', '/device/scenes', body()).then(pick), this.api('POST', '/device/diy-scenes', body()).then(pick).catch(() => [])]);
  const out = { linked: true, scenes: a.map((x) => ({ name: x.name, value: x.value })).concat(d.map((x) => ({ name: x.name, value: x.value, diy: true }))) };
  this.sceneCache.set(id, { at: Date.now(), out }); return out;
};
Govee.prototype.cloudScene = async function (id, value, diy) {
  const m = (this.store.config.goveeCloud || {})[id]; if (!m) throw new Error('That light isn’t matched to your Govee account');
  const v = diy ? +value : { paramId: +(value && value.paramId), id: +(value && value.id) };
  await this.api('POST', '/device/control', { requestId: String(Date.now()), payload: { sku: m.sku, device: m.device, capability: { type: 'devices.capabilities.dynamic_scene', instance: diy ? 'diyScene' : 'lightScene', value: v } } });
};
module.exports = Govee;
