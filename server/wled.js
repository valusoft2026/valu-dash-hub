// WLED light strips/controllers, straight over your Wi-Fi (no account, no Alexa needed).
// Uses WLED's JSON API: /json/info, /json/state, /json/eff, /json/pal, /presets.json
const os = require('os');

const lanPrefixes = () => {
  const out = new Set();
  Object.values(os.networkInterfaces()).flat().forEach((n) => {
    if (n && n.family === 'IPv4' && !n.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(n.address) && !/^172\.(1[7-9]|2\d)\./.test(n.address)) out.add(n.address.split('.').slice(0, 3).join('.'));
  });
  return [...out];
};

class Wled {
  constructor(store) { this.store = store; this.live = {}; this.extra = {}; this.timer = null; this.onChange = null; this.scanning = false; this.missAt = {}; }
  list() { return (this.store.config.wled || []).slice(); }
  save(l) { this.store.saveConfig({ wled: l }); }
  static idOf(mac, ip) { return 'wled-' + String(mac || ip).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  async get(ip, p, ms) { const r = await fetch('http://' + ip + p, { signal: AbortSignal.timeout(ms || 4000) }); if (!r.ok) throw new Error('WLED said ' + r.status); return r.json(); }
  async post(ip, body) { const r = await fetch('http://' + ip + '/json/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ v: true }, body)), signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error('WLED said ' + r.status); return r.json(); }
  async probe(ip, ms) { const j = await this.get(ip, '/json/info', ms || 1200); if (!j || (j.brand !== 'WLED' && !j.leds)) throw new Error('Not a WLED'); return j; }
  // Add by address, or find them all on the Wi-Fi
  async add(ip) {
    ip = String(ip || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!/^[\w.-]+(:\d+)?$/.test(ip)) throw new Error('Type the light’s IP address, like 192.168.1.50');
    let info;
    try { info = await this.probe(ip, 6000); }
    catch (e) {
      const any = await this.get(ip, '/json/info', 4000).then(() => true, () => false);
      throw new Error(any ? 'Something answered at ' + ip + ', but it isn’t running WLED' : 'Nothing answered at ' + ip + ' — check the address, and that the light is powered and on your Wi-Fi');
    }
    const id = Wled.idOf(info.mac, ip), had = this.list().find((x) => x.id === id);
    const r = this.remember([{ ip, info }]);
    return Object.assign(r, { name: info.name || 'WLED', same: had ? had.name + (had.ip !== ip ? ' (it moved from ' + had.ip + ')' : '') : null });
  }
  async scan() {
    if (this.scanning) throw new Error('Already looking — give it a minute');
    this.scanning = true;
    try {
      const found = [], list = lanPrefixes().flatMap((p) => Array.from({ length: 254 }, (_, i) => p + '.' + (i + 1)));
      for (let i = 0; i < list.length; i += 64) await Promise.all(list.slice(i, i + 64).map(async (ip) => { try { found.push({ ip, info: await this.probe(ip) }); } catch (e) { /* nothing there */ } }));
      return this.remember(found);
    } finally { this.scanning = false; }
  }
  remember(found) {
    const l = this.list();
    found.forEach(({ ip, info }) => {
      const id = Wled.idOf(info.mac, ip), cur = l.find((x) => x.id === id);
      if (cur) { cur.ip = ip; cur.leds = (info.leds || {}).count; } else l.push({ id, ip, name: info.name || 'WLED', leds: (info.leds || {}).count, ver: info.ver, rgbw: !!(info.leds && info.leds.rgbw) });
    });
    this.save(l); this.poll(); return { found: found.length, total: l.length };
  }
  remove(id) { this.save(this.list().filter((x) => x.id !== id)); delete this.live[id]; delete this.extra[id]; return { ok: true }; }
  rename(id, name) { const l = this.list(), x = l.find((y) => y.id === id); if (x) { x.name = String(name).slice(0, 40); this.save(l); } return { ok: true }; }
  start(onChange) { this.onChange = onChange; clearInterval(this.timer); this.poll(); this.timer = setInterval(() => this.poll(), 8e3); }
  async poll() {
    let changed = false;
    await Promise.all(this.list().map(async (w) => {
      let s; try { s = await this.get(w.ip, '/json/state', 3000); } catch (e) { s = null; }
      if (!s && Date.now() - (this.lastRefind || 0) > 5 * 60e3 && Date.now() - (this.missAt[w.id] = this.missAt[w.id] || Date.now()) > 60e3) this.refind();
      if (s) delete this.missAt[w.id];
      const key = JSON.stringify(s && [s.on, s.bri, s.ps, s.seg && s.seg[0] && s.seg[0].col, s.seg && s.seg[0] && s.seg[0].fx, s.seg && s.seg[0] && s.seg[0].pal, s.seg && s.seg[0] && s.seg[0].sx]);
      if (key !== (this.live[w.id] || {}).key) changed = true;
      this.live[w.id] = { key, st: s, at: Date.now() };
    }));
    if (changed && this.onChange) this.onChange();
  }
  // Look for lights that stopped answering (new address from the router) — at most every 5 minutes unless asked now
  async refind(now) {
    if (this.scanning || (!now && Date.now() - (this.lastRefind || 0) < 5 * 60e3) || (now && Date.now() - (this.lastRefind || 0) < 20e3)) return;
    this.lastRefind = Date.now(); try { await this.scan(); } catch (e) { /* already looking */ }
  }
  handles(id) { return String(id).startsWith('wled-') && this.list().some((x) => x.id === id); }
  // Shown with the rest of the devices
  devices() {
    return this.list().map((w) => {
      const s = (this.live[w.id] || {}).st, seg = s && s.seg && s.seg[0], c = seg && seg.col && seg.col[0];
      const hex = c ? '#' + c.slice(0, 3).map((n) => ('0' + (n | 0).toString(16)).slice(-2)).join('') : null;
      return { id: w.id, name: w.name, type: 'light', kind: 'strip', look: 'strip', maker: 'WLED', model: 'WLED ' + (w.leds ? w.leds + ' LEDs' : ''), direct: 'wled', online: !!s,
        on: !!(s && s.on), level: s ? Math.max(1, Math.round((s.bri || 0) / 2.55)) : 0, color: hex, preset: s ? s.ps : -1, effect: seg ? seg.fx : 0, palette: seg ? seg.pal : 0, speed: seg ? seg.sx : 128, ip: w.ip };
    });
  }
  async control(id, patch) {
    const w = this.list().find((x) => x.id === id); if (!w) throw new Error('Unknown WLED');
    const b = {};
    if ('on' in patch) b.on = !!patch.on;
    if ('level' in patch) { b.bri = Math.max(1, Math.min(255, Math.round(+patch.level * 2.55))); if (patch.on !== false) b.on = true; }
    const st0 = (this.live[id] || {}).st, segIds = st0 && Array.isArray(st0.seg) && st0.seg.length ? st0.seg.filter((g) => g && g.stop !== 0).map((g) => g.id) : [0];
    const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
    // a colour means "solid colour now": stop any playlist / effect on every segment, or WLED keeps running the effect
    if (patch.kelvin && !patch.color) { const k = Math.max(1900, Math.min(6500, +patch.kelvin)) / 100, cl = (x) => Math.max(0, Math.min(255, Math.round(x))), r = k <= 66 ? 255 : 329.7 * Math.pow(k - 60, -0.1332), g = k <= 66 ? 99.47 * Math.log(k) - 161.1 : 288.1 * Math.pow(k - 60, -0.0755), bl = k >= 66 ? 255 : k <= 19 ? 0 : 138.5 * Math.log(k - 10) - 305; patch = Object.assign({}, patch, { color: '#' + [r, g, bl].map((x) => cl(x).toString(16).padStart(2, '0')).join('') }); }
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) { b.on = true; b.pl = -1; b.seg = segIds.map((sid) => ({ id: sid, col: [rgb(patch.color)], fx: 0 })); }
    if (patch.slot != null && patch.slotColor && /^#[0-9a-f]{6}$/i.test(patch.slotColor)) { const cols = [[], [], []]; cols[+patch.slot] = rgb(patch.slotColor); b.seg = segIds.map((sid) => ({ id: sid, col: cols.map((c, i) => (i === +patch.slot ? c : [])).map((c) => (c.length ? c : undefined)) })); b.seg.forEach((g) => { g.col = g.col.map((c) => c || []); }); }
    if (patch.intensity != null) b.seg = segIds.map((sid) => Object.assign((b.seg || []).find((g) => g.id === sid) || { id: sid }, { ix: Math.max(0, Math.min(255, +patch.intensity)) }));
    if (patch.seg && patch.seg.id != null) { const g = { id: +patch.seg.id }; if ('on' in patch.seg) g.on = !!patch.seg.on; if (patch.seg.bri != null) g.bri = Math.max(0, Math.min(255, +patch.seg.bri)); b.seg = [g]; }
    if (patch.transition != null) b.transition = Math.max(0, Math.min(255, Math.round(+patch.transition * 10)));
    if (patch.nightlight) b.nl = { on: !!patch.nightlight.on, dur: Math.max(1, Math.min(255, +patch.nightlight.dur || 60)), mode: +patch.nightlight.mode || 1 };
    if (patch.sync) b.udpn = { send: !!patch.sync.send, recv: !!patch.sync.recv };
    if (patch.savePreset) { const used = Object.keys(await this.get(w.ip, '/presets.json', 5000).catch(() => ({}))).map(Number); let n = 1; while (used.indexOf(n) >= 0 && n < 250) n++; b.psave = n; b.n = String(patch.savePreset).slice(0, 32); b.ib = true; b.sb = true; delete this.extra[id]; }
    if (patch.kelvin) { const k = Math.max(1900, Math.min(10000, +patch.kelvin)) / 100; const r = k <= 66 ? 255 : 329.7 * Math.pow(k - 60, -0.133); const g = k <= 66 ? 99.47 * Math.log(k) - 161.1 : 288.1 * Math.pow(k - 60, -0.0755); const bl = k >= 66 ? 255 : k <= 19 ? 0 : 138.5 * Math.log(k - 10) - 305; b.on = true; b.pl = -1; b.seg = segIds.map((sid) => ({ id: sid, col: [[r, g, bl].map((x) => Math.max(0, Math.min(255, Math.round(x))))], fx: 0 })); }
    if (patch.preset != null) b.ps = +patch.preset;
    const allSeg = (o) => segIds.map((sid) => Object.assign((b.seg || []).find((g) => g.id === sid) || { id: sid }, o));
    if (patch.effect != null) { b.on = true; b.pl = -1; b.seg = allSeg({ fx: +patch.effect }); }
    if (patch.palette != null) b.seg = allSeg({ pal: +patch.palette });
    if (patch.speed != null) b.seg = allSeg({ sx: Math.max(0, Math.min(255, +patch.speed)) });
    // 0.7.158: the light got a new address from the router (DHCP) — look for it on the network by its MAC, then try once more
    let st; try { st = await this.post(w.ip, b); } catch (e) {
      const ip0 = w.ip; await this.refind(true); const w2 = this.list().find((x) => x.id === id);
      if (!w2 || w2.ip === ip0) throw new Error((w.name || 'The light') + ' isn’t answering at ' + ip0 + ' (is it powered and on Wi-Fi?)');
      console.log('[wled] ' + w.name + ' moved ' + ip0 + ' → ' + w2.ip); st = await this.post(w2.ip, b);
    }
    this.live[id] = { key: null, st: st && st.state ? st.state : st, at: Date.now() };
    return { ok: true };
  }
  // Presets (saved looks), effects and palettes the light knows
  async details(id) {
    const w = this.list().find((x) => x.id === id); if (!w) throw new Error('Unknown WLED');
    const ex = this.extra[id];
    if (ex && Date.now() - ex.at < 4e3) return ex.v;
    const [pr, eff, pal] = await Promise.all([this.get(w.ip, '/presets.json', 5000).catch(() => ({})), this.get(w.ip, '/json/eff', 5000).catch(() => []), this.get(w.ip, '/json/pal', 5000).catch(() => [])]);
    const presets = Object.entries(pr || {}).filter(([k, v]) => +k > 0 && v && typeof v === 'object' && Object.keys(v).length).map(([k, v]) => ({ id: +k, name: v.n || ('Preset ' + k), playlist: !!v.playlist })).sort((a, b) => a.id - b.id);
    const st = (await this.get(w.ip, '/json/state', 4000).catch(() => null)) || (this.live[id] || {}).st || {};
    const v = { state: { transition: (st.transition || 0) / 10, nl: st.nl || null, udpn: st.udpn || null, seg: (st.seg || []).filter((g) => g && g.stop !== 0).map((g) => ({ id: g.id, n: g.n || '', start: g.start, stop: g.stop, on: g.on !== false, bri: g.bri, fx: g.fx, pal: g.pal, sx: g.sx, ix: g.ix, col: (g.col || []).map((c) => '#' + (c || [0, 0, 0]).slice(0, 3).map((n) => ('0' + (n | 0).toString(16)).slice(-2)).join('')) })) }, presets, effects: (eff || []).map((n, i) => ({ id: i, name: n })).filter((e) => e.name && e.name !== 'RSVD' && e.name !== '-'), palettes: (pal || []).map((n, i) => ({ id: i, name: n })), ip: w.ip };
    this.extra[id] = { at: Date.now(), v };
    return v;
  }
  status() { return { lights: this.list().map((w) => ({ id: w.id, name: w.name, ip: w.ip, leds: w.leds, online: !!(this.live[w.id] || {}).st })), scanning: this.scanning }; }
}
module.exports = Wled;
