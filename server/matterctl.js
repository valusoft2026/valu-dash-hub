'use strict';
// Matter controller: Valu Dash pairs Matter devices itself and controls them on your network — no cloud.
// Works for brand-new devices (their setup code) and for devices already in Apple Home, Google Home or
// Alexa ("Turn On Pairing Mode" / "Linked Matter apps" there gives a new code) — Matter lets a device
// belong to several homes at once. Pairing a Matter bridge (Hue, SwitchBot, Aqara…) brings in all its devices.
const EventEmitter = require('events');

const DT = { onoffLight: 0x0100, dimLight: 0x0101, ctLight: 0x010c, colorLight: 0x010d, plug: 0x010a, dimPlug: 0x010b, fan: 0x002b, aggregator: 0x000e, root: 0x0016 };
const cToF = (c) => (c == null ? null : Math.round(c / 100 * 9 / 5 + 32));
const fToC100 = (f) => Math.round((f - 32) * 5 / 9 * 100);
function hsvToHex(h, s) { const f = (n) => { const k = (n + h / 60) % 6; return 1 - s * Math.max(0, Math.min(k, 4 - k, 1)); }; return '#' + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join(''); }
function hexToHs(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return null;
  const n = parseInt(m[1], 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0; if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: mx ? d / mx : 0 };
}

class MatterDevices extends EventEmitter {
  // opts: { store, lib: () => Promise<{ main }>, onChange() }
  constructor(opts) { super(); Object.assign(this, opts); this.node = null; this.status = { running: false, pairing: false, error: '' }; this.hooked = new Set();
    // devices report changes by subscription; check for differences every few seconds and refresh the screens
    setInterval(() => { if (!this.node) return; let h = ''; try { h = JSON.stringify(this.devices()); } catch (e) { return; } if (h !== this.lastHash) { this.lastHash = h; this.onChange(); } }, 2500); }
  get cfg() { return this.store.config.matterCtl || {}; }
  saveCfg(p) { this.store.saveConfig({ matterCtl: Object.assign({}, this.cfg, p) }); }
  async start() {
    if (this.node) return this.node;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const { main } = await this.lib();
      const node = await main.ServerNode.create({ id: 'valudash-controller', network: { port: 5543 }, commissioning: { enabled: false } });
      await node.start();
      this.node = node; this.status = { running: true, error: '' };
      for (const p of node.peers) this.hook(p);
      this.onChange(); return node;
    })().catch((e) => { this.status = { running: false, error: e.message }; this.starting = null; throw e; });
    return this.starting;
  }
  // start only when something is paired (no extra network traffic otherwise)
  async startIfNeeded() { if (this.cfg.used) await this.start().catch((e) => console.log('[matter-ctl]', e.message)); }
  peers() { return this.node ? [...this.node.peers] : []; }
  hook(peer) {
    if (this.hooked.has(peer.id)) return; this.hooked.add(peer.id);
    const bump = () => { clearTimeout(this.bumpT); this.bumpT = setTimeout(() => this.onChange(), 150); };
    try {
      for (const ep of peer.parts) {
        const ev = ep.events || {};
        ['onOff', 'levelControl', 'colorControl', 'thermostat', 'doorLock', 'windowCovering', 'occupancySensing', 'booleanState', 'temperatureMeasurement', 'fanControl'].forEach((c) => {
          const E = ev[c]; if (!E) return;
          Object.keys(E).filter((k) => /\$Changed$/.test(k)).forEach((k) => { try { E[k].on(bump); } catch (e) { /* not observable */ } });
        });
      }
      if (peer.events && peer.events.parts) peer.events.parts.added?.on?.(bump);
    } catch (e) { /* structure not ready yet */ }
  }

  // ---------- pairing ----------
  parse(code) {
    const s = String(code || '').trim();
    if (/^MT:/i.test(s)) return { pairingCode: s.toUpperCase() };
    const d = s.replace(/\D/g, '');
    if (d.length !== 11 && d.length !== 21) throw new Error('Type the 11-digit setup code (or paste the MT: code from the QR)');
    return { pairingCode: d };
  }
  // pairing can take a minute or two: start it and let the screen poll status
  pairStart(code, name) {
    this.parse(code);
    if (this.status.pairing) throw new Error('Already pairing a device — wait for it to finish');
    this.status.last = null;
    this.pair(code, name).then((r) => { this.status.last = { ok: true, t: Date.now(), devices: r.devices }; this.onChange(); }, (e) => { this.status.last = { ok: false, t: Date.now(), error: e.message }; this.onChange(); });
    return { started: true };
  }
  async pair(code, name) {
    const opt = this.parse(code);
    if (this.status.pairing) throw new Error('Already pairing a device — wait for it to finish');
    this.saveCfg({ used: true });
    const node = await this.start();
    this.status.pairing = true; this.onChange();
    try {
      let o = opt;
      if (/^MT:/.test(opt.pairingCode)) {
        const T = require('@matter/main/types'), q = T.QrPairingCodeCodec.decode(opt.pairingCode)[0];
        o = { passcode: q.passcode, longDiscriminator: q.discriminator, discriminator: q.discriminator };
      } else {
        const T = require('@matter/main/types'), m = T.ManualPairingCodeCodec.decode(opt.pairingCode);
        o = { pairingCode: opt.pairingCode, shortDiscriminator: m.shortDiscriminator };
      }
      const timeout = setTimeout(() => {}, 0);
      const peer = await Promise.race([
        node.peers.commission(Object.assign({ timeout: 120e3 }, o)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('No device answered with that code — make sure it’s in pairing mode, powered on and near your network')), 130e3))
      ]);
      clearTimeout(timeout);
      if (name) this.rename(peer.id, name);
      this.hook(peer); this.onChange();
      return { ok: true, id: peer.id, devices: this.devices().filter((d) => d.peer === peer.id).length };
    } catch (e) {
      throw new Error(/attestation|certificat/i.test(e.message) ? 'The device refused the pairing: ' + e.message : e.message);
    } finally { this.status.pairing = false; this.onChange(); }
  }
  rename(peerId, name) { const n = Object.assign({}, this.cfg.names || {}); n[peerId] = String(name || '').slice(0, 50); this.saveCfg({ names: n }); this.onChange(); }
  async remove(peerId) {
    const p = this.peers().find((x) => x.id === peerId); if (!p) throw new Error('That device isn’t paired');
    try { await p.decommission(); } catch (e) { console.log('[matter-ctl] decommission', e.message); }
    try { await p.delete(); } catch (e) { /* gone */ }
    this.hooked.delete(peerId); this.onChange(); return { ok: true };
  }

  // ---------- devices for the dashboard ----------
  info() {
    return { running: !!this.node, pairing: !!this.status.pairing, error: this.status.error || '', last: this.status.last || null,
      peers: this.peers().map((p) => { const b = (p.state && p.state.basicInformation) || {}; return { id: p.id, name: (this.cfg.names || {})[p.id] || b.nodeLabel || b.productName || 'Matter device', maker: b.vendorName || '', model: b.productName || '', online: this.online(p), devices: this.devices().filter((d) => d.peer === p.id).map((d) => d.name) }; }) };
  }
  online(p) { try { return p.state.network ? p.state.network.isOnline !== false : true; } catch (e) { return true; } }
  devices() {
    const out = [];
    this.peers().forEach((p) => {
      let parts; try { parts = [...p.parts]; } catch (e) { return; }
      const b = (p.state && p.state.basicInformation) || {}, base = (this.cfg.names || {})[p.id] || b.nodeLabel || b.productName || 'Matter device';
      const eps = parts.filter((ep) => this.kind(ep));
      eps.forEach((ep, i) => {
        const st = ep.state, k = this.kind(ep), br = st.bridgedDeviceBasicInformation || {};
        const same = eps.filter((e2) => this.kind(e2).type === k.type), tl = { light: 'light', plug: 'plug', switch: 'switch', lock: 'lock', thermostat: 'thermostat', blind: 'blinds', fan: 'fan', sensor: 'sensor' }[k.type];
        const name = br.nodeLabel || br.productName || (eps.length > 1 ? base + ' ' + tl + (same.length > 1 ? ' ' + (same.indexOf(ep) + 1) : '') : base);
        const d = { id: 'mt:' + p.id + ':' + ep.number, peer: p.id, name, direct: 'matter', maker: br.vendorName || b.vendorName || '', model: br.productName || b.productName || '', online: br.reachable !== false && this.online(p) };
        Object.assign(d, k);
        if (st.onOff) d.on = !!st.onOff.onOff;
        if (st.levelControl && st.levelControl.currentLevel != null) d.level = Math.max(1, Math.round(st.levelControl.currentLevel / 2.54));
        if (st.colorControl && st.colorControl.currentHue != null) { d.rgb = true; d.color = hsvToHex(st.colorControl.currentHue / 254 * 360, (st.colorControl.currentSaturation || 0) / 254); }
        if (st.thermostat) { const t = st.thermostat, mode = { 0: 'off', 1: 'auto', 3: 'cool', 4: 'heat' }[t.systemMode] || 'auto'; Object.assign(d, { temp: cToF(t.localTemperature), mode, target: cToF(mode === 'cool' ? t.occupiedCoolingSetpoint : t.occupiedHeatingSetpoint) }); }
        if (st.doorLock) d.locked = st.doorLock.lockState === 1;
        if (st.windowCovering) { const c = st.windowCovering.currentPositionLiftPercent100ths; if (c != null) { d.level = Math.round(100 - c / 100); d.on = d.level > 0; } }
        if (st.occupancySensing) d.motion = !!(st.occupancySensing.occupancy && st.occupancySensing.occupancy.occupied);
        if (st.booleanState) d.open = !st.booleanState.stateValue;
        if (st.temperatureMeasurement && !st.thermostat) d.temp = cToF(st.temperatureMeasurement.measuredValue);
        if (st.relativeHumidityMeasurement) d.humidity = Math.round((st.relativeHumidityMeasurement.measuredValue || 0) / 100);
        if (st.fanControl && st.fanControl.percentCurrent != null) { d.level = st.fanControl.percentCurrent; d.on = d.level > 0; }
        out.push(d);
      });
    });
    return out;
  }
  kind(ep) {
    const st = ep.state || {}, types = ((st.descriptor && st.descriptor.deviceTypeList) || []).map((x) => x.deviceType);
    if (types.includes(DT.aggregator) || types.includes(DT.root)) return null;
    if (st.doorLock) return { type: 'lock' };
    if (st.thermostat) return { type: 'thermostat' };
    if (st.windowCovering) return { type: 'blind' };
    if (st.fanControl) return { type: 'fan' };
    if (st.onOff) return types.includes(DT.plug) || types.includes(DT.dimPlug) ? { type: 'plug' } : types.some((t) => t >= 0x0100 && t <= 0x010d && t !== DT.plug) ? { type: 'light' } : { type: 'switch' };
    if (st.booleanState || st.occupancySensing || st.temperatureMeasurement) return { type: 'sensor' };
    return null;
  }
  handles(id) { return /^mt:/.test(String(id)); }
  ep(id) {
    const m = /^mt:(.+):(\d+)$/.exec(String(id)); if (!m) throw new Error('Unknown Matter device');
    const p = this.peers().find((x) => x.id === m[1]); if (!p) throw new Error('That Matter device isn’t paired any more');
    const ep = [...p.parts].find((e) => e.number === +m[2]); if (!ep) throw new Error('That part of the device is gone');
    return ep;
  }
  async control(id, patch) {
    const ep = this.ep(id), st = ep.state, C = ep.commands;
    if (st.doorLock && patch.locked != null) { await (patch.locked ? C.doorLock.lockDoor({}) : C.doorLock.unlockDoor({})); return; }
    if (st.windowCovering && (patch.level != null || patch.on != null)) { const lv = patch.level != null ? patch.level : patch.on ? 100 : 0; await C.windowCovering.goToLiftPercentage({ liftPercent100thsValue: Math.round((100 - lv) * 100) }); return; }
    if (st.fanControl && (patch.level != null || patch.on === false)) { await ep.set({ fanControl: { percentSetting: patch.on === false ? 0 : Math.round(patch.level) } }); if (patch.on !== false || !st.onOff) return; }
    if (st.thermostat && (patch.target != null || patch.mode)) {
      const t = {}; const mode = patch.mode || ({ 0: 'off', 1: 'auto', 3: 'cool', 4: 'heat' }[st.thermostat.systemMode]);
      if (patch.mode) t.systemMode = { off: 0, auto: 1, cool: 3, heat: 4 }[patch.mode] ?? 1;
      if (patch.target != null) t[mode === 'cool' ? 'occupiedCoolingSetpoint' : 'occupiedHeatingSetpoint'] = fToC100(patch.target);
      await ep.set({ thermostat: t }); return;
    }
    const opt = { optionsMask: {}, optionsOverride: {} };
    if (patch.color && C.colorControl) { const hs = hexToHs(patch.color); if (hs) { const a = { hue: Math.round(hs.h / 360 * 254), saturation: Math.round(hs.s * 254) }; await C.colorControl.moveToHueAndSaturation(Object.assign({ transitionTime: 3 }, a, opt)).catch(() => C.colorControl.moveToHueAndSaturation(Object.assign({ transitionTime: 0 }, a, opt))); } if (st.onOff && !st.onOff.onOff) await C.onOff.on(); }
    if (patch.level != null && C.levelControl) { const lv = Math.max(1, Math.min(254, Math.round(patch.level * 2.54))); await C.levelControl.moveToLevelWithOnOff(Object.assign({ level: lv, transitionTime: 3 }, opt)).catch(() => C.levelControl.moveToLevelWithOnOff(Object.assign({ level: lv, transitionTime: 0 }, opt))); return; }
    if (patch.on != null && C.onOff) await (patch.on ? C.onOff.on() : C.onOff.off());
  }
}
module.exports = MatterDevices;
