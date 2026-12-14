'use strict';
// Matter bridges: Valu Dash shows its devices and sequences to Alexa, Apple Home and Google Home over Matter.
// One bridge per smart home (each with its own pairing code), so each can leave out what that home already has.
//   Alexa  — only what Alexa doesn't already have (direct Govee/Meross/WLED/SmartThings devices) + sequences
//   Apple  — everything Matter can show, minus what's already in Apple Home (sent by the iPhone app)
//   Google — everything Matter can show, minus brands that already work with Google Home (best guess)
// You can tick/untick any device for any bridge in Settings.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const EventEmitter = require('events');

const ECOS = {
  alexa: { name: 'Alexa', port: 5540, product: 'Valu Dash for Alexa' },
  apple: { name: 'Apple Home', port: 5541, product: 'Valu Dash for Apple Home' },
  google: { name: 'Google Home', port: 5542, product: 'Valu Dash for Google Home' }
};
// brands with their own Google Home link — those devices are probably in Google Home already
const GOOGLE_BRANDS = /govee|meross|smartthings|samsung|hue|philips|kasa|tp-?link|tapo|wyze|lifx|ecobee|nest|honeywell|resideo|switchbot|wemo|sengled|lutron|cync|ge lighting|nanoleaf|ring|eufy|aqara|yeelight|wiz\b|feit|leviton|august|yale|schlage|chamberlain|myq|roku|sonos/i;
const norm = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const fToC100 = (f) => Math.round((f - 32) * 5 / 9 * 100);
const c100ToF = (c) => Math.round(c / 100 * 9 / 5 + 32);
function hsvToHex(h, s) { // h 0-360, s 0-1, v 1
  const f = (n) => { const k = (n + h / 60) % 6; return 1 - s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return '#' + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
}
function hexToHs(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return null;
  const n = parseInt(m[1], 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0; if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = Math.round(h * 60); if (h < 0) h += 360;
  return { hue: Math.round(h / 360 * 254), sat: Math.round((mx ? d / mx : 0) * 254) };
}

class MatterBridges extends EventEmitter {
  /** o: { store, dataDir, devices(), sequences(), control(id, patch), runSequence(id), stopSequence(id), seqActive(id) } */
  constructor(o) {
    super(); Object.assign(this, o);
    this.dir = path.join(this.dataDir, 'matter'); fs.mkdirSync(this.dir, { recursive: true });
    this.nodes = {};    // eco -> { node, agg, eps: Map(key -> { ep, kind, id }) , codes }
    this.status = {};   // eco -> { running, error, codes, commissioned }
    this.M = null;
  }
  get cfg() { return Object.assign({ on: false, bridges: {} }, this.store.config.matter || {}); }
  bcfg(eco) { return Object.assign({ on: true, pick: {}, seqs: true, known: [], split: eco !== 'alexa' }, this.cfg.bridges[eco] || {}); }
  // A bridge can be split: one small bridge per room (Apple / Google then put everything from it in that room) plus one just for sequences.
  // Node keys: 'apple' (the main one — sequences only when split) and 'apple~<roomId>' for each room.
  ecoOf(nk) { return String(nk).split('~')[0]; }
  roomName(rid) { const r = (this.rooms ? this.rooms() : []).find((x) => x.id === rid); return r ? r.name : 'No room'; }
  nodeKeys(eco) {
    const b = this.bcfg(eco); if (!b.split) return [eco];
    const rs = new Set(this.plan(eco).filter((x) => x.on).map((x) => x.room || '_none'));
    return [eco].concat([...rs].sort().map((r) => eco + '~' + r));
  }
  saveCfg(patch) { this.store.saveConfig({ matter: Object.assign({}, this.cfg, patch) }); this.emit('update'); }

  // ---------- what each smart home gets ----------
  kindOf(d) {
    if (d.type === 'light') return d.rgb || d.color ? 'color' : d.level != null || d.dim ? 'dim' : 'light';
    if (d.type === 'plug' || d.type === 'fan' || d.type === 'switch') return 'plug';
    if (d.type === 'thermostat') return 'thermostat';
    if (d.type === 'sensor') return typeof d.temp === 'number' ? 'temp' : d.motion != null ? 'motion' : d.open != null ? 'contact' : null;
    return null;
  }
  // the device list for one smart home, with why each is in or out
  plan(eco) {
    const b = this.bcfg(eco), all = this.devices().filter((d) => this.kindOf(d));
    const known = new Set((b.known || []).map(norm));
    const alexaNames = new Set(this.devices().filter((d) => !d.direct).map((d) => norm(d.name)));
    return all.map((d) => {
      let def = true, why = '';
      if (d.direct === 'matter') { def = false; why = 'Already a Matter device — add it to this home with its own code'; }
      else if (eco === 'alexa') { def = false; why = !d.direct ? 'Already in Alexa' : alexaNames.has(norm(d.name)) ? 'Alexa has one with the same name' : 'Alexa gets sequences only — tick to add this device too'; }
      if (eco === 'apple' || eco === 'google') { def = false; why = why || 'Tick it to add it'; }
      if (eco === 'apple' && known.has(norm(d.name))) { def = false; why = 'Already in Apple Home'; }
      if (eco === 'google') { if (known.has(norm(d.name))) { def = false; why = 'Already in Google Home'; } else if (GOOGLE_BRANDS.test([d.maker, d.brand, d.model, d.name].join(' '))) { def = false; why = 'Its brand probably links to Google Home already'; } }
      const pick = b.pick[d.id];
      return { id: d.id, name: d.name, native: /^Already (in|a Matter)|same name/.test(why), room: d.room || null, roomName: d.room ? this.roomName(d.room) : 'No room', kind: this.kindOf(d), on: pick == null ? def : !!pick, auto: pick == null, why };
    });
  }
  setPicks(eco, ids, on) { const b = this.bcfg(eco); b.pick = Object.assign({}, b.pick); (ids || []).forEach((id) => { b.pick[String(id)] = !!on; }); this.saveCfg({ bridges: Object.assign({}, this.cfg.bridges, { [eco]: b }) }); this.resync(eco); }
  setPick(eco, id, on) { const b = this.bcfg(eco); b.pick = Object.assign({}, b.pick, { [id]: on == null ? undefined : !!on }); if (on == null) delete b.pick[id]; this.saveCfg({ bridges: Object.assign({}, this.cfg.bridges, { [eco]: b }) }); this.resync(eco); }
  setKnown(eco, names) { const b = this.bcfg(eco); b.known = (names || []).map(String).slice(0, 2000); this.saveCfg({ bridges: Object.assign({}, this.cfg.bridges, { [eco]: b }) }); this.resync(eco); }
  setBridge(eco, patch) { Object.keys(patch || {}).forEach((k) => patch[k] === undefined && delete patch[k]); const b = Object.assign(this.bcfg(eco), patch || {}); this.saveCfg({ bridges: Object.assign({}, this.cfg.bridges, { [eco]: b }) }); return this.cfg.on ? (b.on ? this.stopOne(eco).then(() => this.startOne(eco)) : this.stopOne(eco)) : null; }

  // ---------- running ----------
  async lib() {
    if (this.M) return this.M;
    const main = require('@matter/main');
    main.Environment.default.vars.set('storage.path', this.dir);
    main.Environment.default.vars.set('log.level', 'warn');
    this.M = { main, dev: require('@matter/main/devices'), beh: require('@matter/main/behaviors'), endp: require('@matter/main/endpoints') };
    return this.M;
  }
  async setOn(on) { this.saveCfg({ on: !!on }); if (on) await this.startAll(); else await this.stopAll(); }
  bridgeKeys() { return Object.keys(this.nodes); }
  async startAll() { if (!this.cfg.on) return; for (const eco of Object.keys(ECOS)) if (this.bcfg(eco).on) await this.startOne(eco).catch((e) => { this.status[eco] = { error: e.message }; console.log('[matter]', eco, e.message); }); }
  async stopAll() { for (const eco of Object.keys(ECOS)) await this.stopOne(eco); }
  async stopOne(eco) { for (const nk of Object.keys(this.nodes).filter((k) => this.ecoOf(k) === eco)) await this.stopNode(nk); this.status[eco] = { running: false }; this.emit('update'); }
  async stopNode(nk) { const n = this.nodes[nk]; delete this.nodes[nk]; if (n) { try { await n.node.close(); } catch (e) { /* closed */ } } if (nk.includes('~')) delete this.status[nk]; else this.status[nk] = { running: false }; }
  secret(nk) {   // a stable pairing passcode/discriminator (and network port) per bridge
    const all = Object.assign({}, this.store.config.matterIds || {});
    if (!all[nk]) {
      let pc; do { pc = 10000000 + crypto.randomInt(89999999); } while ([11111111, 22222222, 33333333, 44444444, 55555555, 66666666, 77777777, 88888888, 12345678, 87654321].includes(pc));
      all[nk] = { passcode: pc, discriminator: crypto.randomInt(4096), serial: crypto.randomBytes(6).toString('hex') };
    }
    if (!all[nk].port) { const used = new Set(Object.values(all).map((x) => x.port).filter(Boolean).concat(Object.values(ECOS).map((e) => e.port))); let p = ECOS[nk] ? ECOS[nk].port : 5550; while (!ECOS[nk] && used.has(p)) p++; all[nk].port = p; }
    this.store.saveConfig({ matterIds: all });
    return all[nk];
  }
  async startOne(eco) {   // start every bridge this smart home needs (one, or one per room + sequences)
    const want = this.nodeKeys(eco);
    for (const nk of Object.keys(this.nodes)) if (this.ecoOf(nk) === eco && !want.includes(nk)) await this.stopNode(nk);
    for (const nk of want) if (!this.nodes[nk]) await this.startNode(nk).catch((e) => { this.status[nk] = { error: e.message }; console.log('[matter]', nk, e.message); });
    this.emit('update');
  }
  async startNode(nk) {
    if (this.nodes[nk]) return;
    const eco = this.ecoOf(nk), split = this.bcfg(eco).split, rid = nk.includes('~') ? nk.split('~')[1] : null;
    const { main, dev, beh, endp } = await this.lib(), id = this.secret(nk);
    const label = rid ? ('Valu Dash ' + (rid === '_none' ? 'Other' : this.roomName(rid))).slice(0, 32) : split ? 'Valu Dash Sequences' : ECOS[eco].product;
    const E = { port: id.port, product: label };
    const node = await main.ServerNode.create({
      id: 'valudash-' + nk.replace(/[^A-Za-z0-9-]/g, '-'),
      network: { port: E.port },
      commissioning: { passcode: id.passcode, discriminator: id.discriminator },
      productDescription: { name: E.product, deviceType: endp.AggregatorEndpoint.deviceType },
      basicInformation: { vendorName: 'Valu Dash', vendorId: main.VendorId(0xfff1), nodeLabel: E.product, productName: E.product, productLabel: E.product, productId: 0x8000 + Object.keys(ECOS).indexOf(eco), serialNumber: ('VD-' + nk.replace(/[^A-Za-z0-9-]/g, '') + '-' + id.serial).slice(0, 32), uniqueId: 'vd' + eco + id.serial }
    });
    const agg = new main.Endpoint(endp.AggregatorEndpoint, { id: 'devices' });
    await node.add(agg);
    const n = { node, agg, eps: new Map(), main, dev, beh };
    this.nodes[nk] = n;
    await this.fill(nk);
    this.status[nk] = { running: false, starting: true, label };
    this.startedAt = Date.now();   // 0.7.189: see quiet()
    const started = node.start().catch((e) => { this.status[nk] = { error: e.message, label }; console.log('[matter] start', nk, e.message); this.emit('update'); });
    await Promise.race([started, new Promise((r) => setTimeout(r, 8000))]);   // a bridge can take a while to go online — show its code anyway
    const pc = node.state.commissioning.pairingCodes;
    this.status[nk] = { running: true, manual: pc.manualPairingCode, qr: pc.qrPairingCode, commissioned: node.state.commissioning.commissioned, label };
    node.lifecycle.commissioned.on(() => { if (this.status[nk]) this.status[nk].commissioned = true; this.emit('update'); });
    node.lifecycle.decommissioned.on(() => { if (this.status[nk]) this.status[nk].commissioned = false; this.emit('update'); });
    this.emit('update');
  }
  // add / remove endpoints so the bridge matches what's ticked
  async resync(eco) {
    if (!Object.keys(this.nodes).some((k) => this.ecoOf(k) === eco)) return;
    await this.startOne(eco);   // rooms added / emptied
    for (const nk of Object.keys(this.nodes).filter((k) => this.ecoOf(k) === eco)) await this.fill(nk);
  }
  async fill(nk) {
    const n = this.nodes[nk]; if (!n) return;
    const eco = this.ecoOf(nk), split = this.bcfg(eco).split, rid = nk.includes('~') ? nk.split('~')[1] : null;
    const want = new Map();
    this.plan(eco).filter((x) => x.on && (!split || (rid && (x.room || '_none') === rid))).forEach((x) => want.set('d-' + x.id, x));
    if (this.bcfg(eco).seqs && !rid) this.sequences().filter((s) => s.on !== false).forEach((s) => want.set('s-' + s.id, { id: s.id, name: s.name, kind: 'seq' }));
    for (const [k, v] of n.eps) if (!want.has(k) || want.get(k).kind !== v.kind) { try { await v.ep.close(); } catch (e) { /* gone */ } n.eps.delete(k); }
    for (const [k, x] of want) if (!n.eps.has(k)) { try { await this.addEp(n, k, x); } catch (e) { let m = e.message, c = e.cause; while (c) { m += ' / ' + c.message; c = c.cause; } (e.errors || []).forEach((z) => { m += ' / ' + z.message; }); console.log('[matter] add', x.name, m); } }
    this.sync(nk);
  }
  epId(k) { return k.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) + '_' + crypto.createHash('md5').update(k).digest('hex').slice(0, 6); }
  async addEp(n, k, x) {
    const { main, dev, beh } = n, B = beh.BridgedDeviceBasicInformationServer;
    const label = String(x.name).slice(0, 32);
    const info = { bridgedDeviceBasicInformation: { nodeLabel: label, productName: label, productLabel: label, vendorName: 'Valu Dash', serialNumber: crypto.createHash('md5').update(k).digest('hex').slice(0, 16), reachable: true } };
    let T;
    if (x.kind === 'light') T = dev.OnOffLightDevice.with(B);
    else if (x.kind === 'dim') T = dev.DimmableLightDevice.with(B);
    else if (x.kind === 'color') T = dev.ExtendedColorLightDevice.with(B, beh.ColorControlServer.with('HueSaturation', 'Xy', 'ColorTemperature'));
    else if (x.kind === 'plug') T = dev.OnOffPlugInUnitDevice.with(B);
    else if (x.kind === 'seq') {
      // A sequence acts on the voice COMMAND itself ("Alexa, turn off …"), not on a state change — so "off" works
      // even when the switch already looks off in Alexa / Apple Home / Google (the old way silently did nothing then).
      const me = this, sid = x.id;
      class SeqOnOff extends beh.OnOffServer {
        on() { me.seqCmd(sid, true, me.whoSent(this.context)); return super.on(); }
        off() { me.seqCmd(sid, false, me.whoSent(this.context)); return super.off(); }
        toggle() { me.seqCmd(sid, !this.state.onOff, me.whoSent(this.context)); return super.toggle(); }
      }
      T = dev.OnOffPlugInUnitDevice.with(B, SeqOnOff);
    }
    else if (x.kind === 'thermostat') T = dev.ThermostatDevice.with(B, beh.ThermostatServer.with('Heating', 'Cooling'));
    else if (x.kind === 'temp') T = dev.TemperatureSensorDevice.with(B);
    else if (x.kind === 'motion') T = dev.OccupancySensorDevice.with(B);
    else if (x.kind === 'contact') T = dev.ContactSensorDevice.with(B);
    if (!T) return;
    const opts = Object.assign({ id: this.epId(k) }, info);
    if (x.kind === 'thermostat') opts.thermostat = { controlSequenceOfOperation: 4, systemMode: 4, localTemperature: 2000, occupiedHeatingSetpoint: 2100, occupiedCoolingSetpoint: 2400 };
    if (x.kind === 'color') opts.colorControl = { colorMode: 0, enhancedColorMode: 0, currentHue: 0, currentSaturation: 0, currentX: 24939, currentY: 24701, colorTemperatureMireds: 370, colorTempPhysicalMinMireds: 153, colorTempPhysicalMaxMireds: 500, coupleColorTempToLevelMinMireds: 153, startUpColorTemperatureMireds: null, remainingTime: 0 };
    if (x.kind === 'motion') opts.occupancySensing = { occupancy: { occupied: false }, occupancySensorType: 0, occupancySensorTypeBitmap: { pir: true } };
    const ep = new main.Endpoint(T, opts);
    await n.agg.add(ep);
    const rec = { ep, kind: x.kind, id: x.id }; n.eps.set(k, rec);
    // commands coming from Alexa / Siri / Google
    const dv = () => this.devices().find((d) => d.id === x.id) || {};
    if (x.kind === 'seq') return;   // commands are handled in SeqOnOff (seqCmd) above
    if (ep.events.onOff) ep.events.onOff.onOff$Changed.on((v) => { if (!!dv().on !== !!v && v && this.quiet('turn on of ' + (dv().name || x.id))) { setTimeout(() => this.sync(), 1500); return; } if (!!dv().on !== !!v) this.control(x.id, { on: !!v }).catch((e) => console.log('[matter] control', e.message)); });
    if (ep.events.levelControl) ep.events.levelControl.currentLevel$Changed.on((v) => { if (v == null) return; const pct = Math.max(1, Math.round(v / 254 * 100)); if (Math.abs((dv().level || 0) - pct) > 1) this.control(x.id, { level: pct, on: true }).catch(() => {}); });
    if (ep.events.colorControl) {
      let t = null; const send = () => { clearTimeout(t); t = setTimeout(() => { const st = ep.state.colorControl, hex = hsvToHex(st.currentHue / 254 * 360, st.currentSaturation / 254); if (String(dv().color || '').toLowerCase() !== hex) this.control(x.id, { color: hex, on: true }).catch(() => {}); }, 350); };
      ep.events.colorControl.currentHue$Changed.on(send); ep.events.colorControl.currentSaturation$Changed.on(send);
    }
    if (ep.events.thermostat) {
      const tgt = (v) => { if (v == null) return; const f = c100ToF(v); if (dv().target !== f) this.control(x.id, { target: f }).catch(() => {}); };
      ep.events.thermostat.occupiedHeatingSetpoint$Changed.on(tgt); ep.events.thermostat.occupiedCoolingSetpoint$Changed.on(tgt);
      ep.events.thermostat.systemMode$Changed.on((v) => { const m = { 0: 'off', 1: 'auto', 3: 'cool', 4: 'heat' }[v]; if (m && dv().mode !== m) this.control(x.id, { mode: m }).catch(() => {}); });
    }
  }
  // a voice/app command for a sequence switch: On runs it (unless it's already on), Off always turns it off
  // Which app sent a command (Alexa, Apple Home, Google, SmartThings) — from the Matter fabric it came in on, so the
  // sequence log can say "turned off by Alexa" (Alexa Hunches / routines / groups switch these too).
  whoSent(ctx) {
    try {
      const ses = ctx && ctx.session, f = ses && (ses.associatedFabric || ses.fabric) || (ctx && ctx.fabric && typeof ctx.fabric === 'object' ? ctx.fabric : null);
      const v = f && (f.rootVendorId != null ? f.rootVendorId : f.vendorId), lbl = f && f.label ? String(f.label) : '';
      const by = { 4631: 'Alexa', 4937: 'Apple Home', 24582: 'Google Home', 4362: 'SmartThings', 4996: 'Home Assistant' }[+v];
      return by || (lbl ? lbl.slice(0, 30) : v != null ? 'Matter app ' + v : '');
    } catch (e) { return ''; }
  }
  // 0.7.189: right after the hub (re)starts, Alexa reconnects and replays the last on/off it remembers for each switch —
  // that turned on "Christmas lights" (and anything a sequence controls) every time the hub was updated in the evening.
  // Commands in the first 2 minutes after a bridge starts are ignored and logged.
  quiet(what) { if (this.startedAt && Date.now() - this.startedAt < 120e3) { console.log('[matter] ignored', what, '— sent while the bridge was reconnecting after a restart'); return true; } return false; }
  seqCmd(id, want, who) {
    if (want && this.quiet('turn on of sequence ' + id + (who ? ' from ' + who : ''))) { setTimeout(() => this.sync(), 1500); return; }
    const k = id + (want ? '+' : '-'), now = Date.now(); this.seqLast = this.seqLast || {};
    if (this.seqLast[k] && now - this.seqLast[k] < 3000) return; this.seqLast[k] = now;   // Alexa sometimes repeats a command
    setTimeout(() => {
      const on = this.seqActive ? this.seqActive(id) : false;
      if (want && !on) this.runSequence(id, who).then(() => { if (!(this.seqActive && this.seqActive(id))) setTimeout(() => this.sync(), 1500); }, (e) => console.log('[matter] sequence', e.message));
      else if (!want && this.stopSequence) this.stopSequence(id, who).then(() => setTimeout(() => this.sync(), 300), (e) => console.log('[matter] sequence off', e.message));
      else this.sync();
    }, 0);
  }
  // push Valu Dash's current state into every bridge
  sync(only) {
    const devs = new Map(this.devices().map((d) => [d.id, d]));
    for (const nk of Object.keys(this.nodes).filter((k) => !only || k === only || this.ecoOf(k) === only)) {
      const n = this.nodes[nk]; if (!n) continue;
      for (const [k, r] of n.eps) {
        if (r.kind === 'seq') { const on = !!(this.seqActive && this.seqActive(r.id)); if (r.ep.state.onOff.onOff !== on) { this.seqSyncing = true; r.ep.set({ onOff: { onOff: on } }).catch(() => {}).finally(() => { this.seqSyncing = false; }); } continue; }
        const d = devs.get(r.id), st = {};
        if (!d) { r.ep.set({ bridgedDeviceBasicInformation: { reachable: false } }).catch(() => {}); continue; }
        const reach = d.online !== false;
        if (r.ep.state.bridgedDeviceBasicInformation.reachable !== reach) st.bridgedDeviceBasicInformation = { reachable: reach };
        if (['light', 'dim', 'color', 'plug'].includes(r.kind) && r.ep.state.onOff.onOff !== !!d.on) st.onOff = { onOff: !!d.on };
        if ((r.kind === 'dim' || r.kind === 'color') && d.level != null) { const lv = Math.max(1, Math.min(254, Math.round(d.level / 100 * 254))); if (Math.abs(r.ep.state.levelControl.currentLevel - lv) > 2) st.levelControl = { currentLevel: lv }; }
        if (r.kind === 'color' && d.color) { const hs = hexToHs(d.color); if (hs && (Math.abs(r.ep.state.colorControl.currentHue - hs.hue) > 2 || Math.abs(r.ep.state.colorControl.currentSaturation - hs.sat) > 2)) st.colorControl = { currentHue: hs.hue, currentSaturation: hs.sat }; }
        if (r.kind === 'thermostat') {
          const t = {}; if (typeof d.temp === 'number') t.localTemperature = fToC100(d.temp);
          if (typeof d.target === 'number') { const c = fToC100(d.target); if (d.mode === 'cool') t.occupiedCoolingSetpoint = c; else t.occupiedHeatingSetpoint = c; }
          const sm = { off: 0, auto: 1, cool: 3, heat: 4 }[d.mode]; if (sm != null) t.systemMode = sm;
          Object.keys(t).forEach((x) => { if (r.ep.state.thermostat[x] === t[x]) delete t[x]; }); if (Object.keys(t).length) st.thermostat = t;
        }
        if (r.kind === 'temp' && typeof d.temp === 'number') { const c = fToC100(d.temp); if (r.ep.state.temperatureMeasurement.measuredValue !== c) st.temperatureMeasurement = { measuredValue: c }; }
        if (r.kind === 'motion') { const o = !!d.motion; if (r.ep.state.occupancySensing.occupancy.occupied !== o) st.occupancySensing = { occupancy: { occupied: o } }; }
        if (r.kind === 'contact') { const closed = d.open === false; if (r.ep.state.booleanState.stateValue !== closed) st.booleanState = { stateValue: closed }; }
        if (Object.keys(st).length) r.ep.set(st).catch((e) => console.log('[matter] update', d.name, e.message));
      }
    }
  }
  info() {
    return {
      on: !!this.cfg.on,
      bridges: Object.keys(ECOS).map((eco) => {
        const st = this.status[eco] || {}, plan = this.plan(eco);
        return { id: eco, name: ECOS[eco].name, port: ECOS[eco].port, on: this.bcfg(eco).on, seqs: this.bcfg(eco).seqs, running: !!this.nodes[eco], error: /mdns|EAFNOSUPPORT|::\]?:?5353/i.test(st.error || '') ? 'Network discovery (mDNS/IPv6) won’t start — check IPv6 is on for the server' : (st.error || ''), manual: st.manual || '', qr: st.qr || '', commissioned: !!st.commissioned,
          count: plan.filter((x) => x.on).length, known: (this.bcfg(eco).known || []).length, devices: plan, split: !!this.bcfg(eco).split,
          rooms: this.bcfg(eco).split ? this.nodeKeys(eco).filter((k) => k.includes('~')).map((k) => { const s2 = this.status[k] || {}, rid = k.split('~')[1]; return { key: k, name: rid === '_none' ? 'Other' : this.roomName(rid), label: s2.label || '', running: !!this.nodes[k], manual: s2.manual || '', qr: s2.qr || '', commissioned: !!s2.commissioned, error: s2.error || '', count: plan.filter((x) => x.on && (x.room || '_none') === rid).length }; }) : [] };
      })
    };
  }
}
module.exports = MatterBridges;
