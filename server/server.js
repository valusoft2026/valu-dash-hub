'use strict';
// Valu Dash server: serves the web panel and talks to Amazon for it.
// Run on your home server, then open http://<server>:47823 in any browser on your network.
const http = require('http');
// Docker often has no working IPv6; without this, Node's fetch can hang for minutes (weather and news stuck on Loading)
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (e) { /* older Node */ }
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const AlexaService = require('./alexa');
const RingService = require('./ring');
const CameraService = require('./cameras');
const G2R_PORT = +process.env.G2R_API_PORT || 47830;
const AIService = require('./ai');
const HomeKitService = require('./homekit');
const FireTV = require('./firetv');
const Govee = require('./govee');
const Brands = require('./brands');
const ptz = require('./ptz');
const Insights = require('./insights');
const Calendars = require('./calendars');
const GCal = require('./gcal');
const SmartThings = require('./smartthings');
const pics = require('./pics');
const Spotify = require('./spotify');
const Wled = require('./wled');
const Agent = require('./agent');
const Voice = require('./voice');
const TOTP = require('./totp');
const net = require('net');

const PORT = Number(process.env.PORT) || 47823;
const LOGIN_PORT = Number(process.env.VALU_LOGIN_PORT) || 47824;   // Amazon sign-in page
const WEBRTC_PORT = Number(process.env.VALU_WEBRTC_PORT) || 47825; // live video (WebRTC)
const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.VALU_DATA || path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const IMG = path.join(DATA, 'images');
fs.mkdirSync(IMG, { recursive: true });

function lanIp() {
  if (process.env.VALU_IP) return process.env.VALU_IP;
  const skip = /^(docker|br-|veth|virbr|lxc|cni|flannel|tailscale|utun|zt|vmnet|vboxnet|bridge)/i;
  const cands = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) cands.push(n.address);
  }
  const lan = cands.find((a) => /^192\.168\./.test(a)) || cands.find((a) => /^10\./.test(a)) || cands.find((a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a));
  return lan || cands[0] || '127.0.0.1';
}
const IP = lanIp();

// ---------- tiny JSON store ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, obj) {
  const p = path.join(DATA, file);
  fs.writeFileSync(p + '.tmp', JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}
const store = {
  config: readJson('config.json', {}),
  layout: readJson('layout.json', { rooms: [], placements: {} }),
  sessions: readJson('sessions.json', {}),
  saveConfig(patch) { Object.assign(this.config, patch); writeJson('config.json', this.config); },
  saveSessions() { writeJson('sessions.json', this.sessions); },
  saveLayout(layout) { this.layout = layout; writeJson('layout.json', layout); }
};

const alexa = new AlexaService(store, { ip: IP, proxyPort: LOGIN_PORT });
const ring = new RingService(store);
const cams = new CameraService(store, ring, { webrtcPort: WEBRTC_PORT, dataDir: DATA });
const { HlsVod } = require('./hlsvod');
const hlsVod = new HlsVod({ dir: DATA, ffmpeg: process.env.FFMPEG || 'ffmpeg', vcodec: (f) => cams.vcodec(f) });   // 0.7.248: native HLS playback of recordings
const ai = new AIService(store, cams, ring, { dataDir: DATA });
const Cloud = require('./cloud');
const cloud = new Cloud(store, cams, ai, DATA);
cloud.on('update', () => schedulePush && schedulePush());
// The second AI engine: smart search by words or by photo (CLIP), and "what it looks like" for each detection.
const Clip = require('./clip');
const clip = new Clip({ dataDir: DATA, eventsDir: ai.dataDir, cams });
ai.clip = clip;   // CLIP double-checks packages
ai.on('event', (ev) => clip.add(ev));
clip.onRelabel = (ev, k) => { if (ai.relabel(ev.id, ev.t, k.group, k.label)) { console.log('[ai] ' + (ev.camName || ev.cam) + ': second look says ' + (k.label === 'motion' ? 'not a vehicle' : k.label) + ' (' + Math.round(k.p * 100) + '%), not ' + (k.was || ev.was || 'person')); const line = 'event: relabeled\ndata: ' + JSON.stringify({ id: ev.id, group: k.group, label: k.label }) + '\n\n'; clients.forEach((c) => { try { c.write(line); } catch (e) { /* gone */ } }); } };
clip.onDescribe = (ev, desc) => { const line = 'event: described\ndata: ' + JSON.stringify({ id: ev.id, cam: ev.cam, t: ev.t, desc }) + '\n\n'; clients.forEach((c) => { try { c.write(line); } catch (e) { /* gone */ } }); };
const homekit = new HomeKitService(store, cams, ring, ai, { dataDir: DATA });
// 0.7.216: doorbell presses from RTSP doorbells (Reolink "Visitor" over ONVIF, or its webhook) — handled exactly like a
// Ring press: a sighting with a picture (→ phone alert, sequences, timeline) and the HomeKit doorbell
const OnvifEvents = require('./onvif-events');
const onvifEv = new OnvifEvents(cams, store);
onvifEv.on('event', (e) => { if (e.kind !== 'ding') return; ai.onRing({ cam: e.cam, kind: 'ding', t: e.t }).catch(() => {}); try { homekit.onEvent(e.cam, 'ding'); } catch (er) { /* HomeKit off */ } });
const firetv = new FireTV(store, alexa, { dataDir: DATA });
const govee = new Govee(store);
const brands = new Brands(store);
const Climate = require('./climate');
const climate = new Climate(DATA, () => shown().visible.concat(shown().hidden), async () => { const w = await routes['GET /api/weather'](); return w && w.current && w.current.temperature_2m; });
const insights = new Insights(store, DATA, () => shown().visible, (id, patch) => routes['POST /api/device']({ id, patch }, { sess: null }), (text) => { const sp = alexa.speakers.filter((x) => x.online && x.type === 'echo').map((x) => x.id); return alexa.announce(text, sp, 'announce'); });
const ListHistory = require('./listhist');
const listHist = new ListHistory(DATA);
const listOut = async (list) => { const items = await alexa.listItems(list); try { listHist.see(list, items); } catch (e) { /* ignore */ } let suggest = []; try { suggest = listHist.suggest(list, items); } catch (e) { /* ignore */ } return { items: items.map(({ created, ...x }) => x), suggest }; };
const calendars = new Calendars(store);
const gcal = new GCal(store);
cloud.gcal = gcal;   // Google Drive copies can reuse the Google sign-in
const smartthings = new SmartThings(store);
const spotify = new Spotify(store);
calendars.extra = () => gcal.view();
const wled = new Wled(store);
const agent = new Agent({ looks: () => store.config.looks || [], insights, devices: () => { const sh = shown(); return sh.visible.concat((sh.hidden || []).filter((d) => !d.alexaNoVideo)); }, /* hidden = not on my screens; still controllable by name (0.7.159) */ rooms: () => store.layout.rooms || [], routines: () => (alexa.status.mode === 'live' ? alexa.routineList() : []),
  satVolume: async (id, vol, delta) => { const x = sats().find((y) => y.id === id); if (!x) throw new Error('Unknown speaker'); const cur = satSettings(x).volume, nv = Math.max(0, Math.min(100, vol != null ? vol : cur + (delta || 0))); await routes['POST /api/satellites/save']({ id, settings: { volume: nv } }); return nv; },
  control: (ctx, id, patch) => routes['POST /api/device']({ id, patch }, ctx), routine: (ctx, id) => routes['POST /api/routine']({ id }, ctx),
  // 0.7.186: "add the dentist tomorrow at 3 to my calendar" — Dash puts it on the main Google calendar
  addEvent: async (a) => {
    const st = gcal.status(); if (!st.connected || !st.calendars.length) throw new Error('No Google calendar is connected (Settings → Lists → Calendars)');
    const cal = st.calendars.find((c) => c.primary) || st.calendars[0], title = String(a.title).slice(0, 200);
    const b = { cal: cal.id, title, where: a.where || undefined };
    if (a.allDay || (a.day && !a.start)) { b.allDay = true; b.day = String(a.day || a.start || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(b.day)) throw new Error('Which day?'); }
    else { b.start = Date.parse(String(a.start)); b.end = a.end ? Date.parse(String(a.end)) : b.start + 3600e3; if (!b.start) throw new Error('What time?'); }
    await gcal.create(b);
    const when = b.allDay ? new Date(b.day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : new Date(b.start).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return { calendar: cal.name || 'your calendar', when };
  },
  addToList: async (text) => { const L = await alexa.lists(), want = store.config.defaultList, l = L.find((x) => x.id === want) || L.find((x) => /shop/i.test(x.name + ' ' + (x.type || ''))) || L[0];
    if (!l) throw new Error('No lists yet'); await alexa.addListItem(l.id, text); setTimeout(() => listSync.syncAll().catch(() => {}), 1500); return l.name; },
  alexa: (echo, text) => { if (echo) return alexa.command(echo, text); const v = alexa.voiceEcho(); if (!v) throw new Error('No Echo to send that to'); return alexa.call('sendSequenceCommand', v.serial, 'textCommand', text); } });
const { Research } = require('./research');
const { Health } = require('./health');
agent.research = new Research({ llm: { url: () => insights.llmUrl(), model: () => agent.aiModel() }, place: () => loc().name });
setTimeout(function warmAi() { insights.goodModel().then((m) => m && console.log('[ai] using model ' + m), () => {}); setTimeout(warmAi, 50 * 60e3).unref(); }, 20e3).unref();
const voice = new Voice({ store, agent, devices: () => shown().visible, weather: () => routes['GET /api/weather'](), llm: { url: () => insights.llmUrl(), model: () => agent.aiModel(), bad: (m) => insights.markBad(m) } });
brands.onState = (id, st) => { alexa.setState(id, st, 5000); push(); };
brands.onList = () => schedulePush && schedulePush();
brands.alexaLive = () => alexa.status.mode === 'live';
// Computers — wake with Wake-on-LAN, sleep / shut down over SSH (see server/computers.js)
const Computers = require('./computers');
const Updates = require('./updates');
const updates = new Updates({ dataDir: DATA, root: ROOT });
const DemoHub = require('./demohub');
const demohub = new DemoHub(store); demohub.voice = voice;   // Talk to Dash in the demo house: speech-to-text and voices only, never the house
const computers = new Computers(store, DATA, () => schedulePush && schedulePush());
computers.pressDev = (id) => routes['POST /api/device']({ id, patch: { on: true } }, { sess: null });   // SwitchBot Bot in press mode
// Sequences — "when / only if / do" automations (see server/sequences.js)
const Sequences = require('./sequences');
const seqs = new Sequences({ store, dataDir: DATA, rooms: () => store.layout.rooms || [], devices: () => shown().visible.concat(shown().hidden), routines: () => (alexa.status.mode === 'live' ? alexa.routineList() : []),
  control: (id, patch) => routes['POST /api/device']({ id, patch }, { sess: null }), routine: (id) => alexa.runRoutine(String(id)),
  scene: async (id, sc) => {   // a device's own scene: Govee scene, WLED preset/effect, LIFX effect, or a saved look
    if (sc.k === 'govee') {
      // 0.7.229: no Govee match right now → still turn the light on (through Alexa or whatever controls it) instead of failing the step
      if (!govee.cloudHas(sc.dev || id) && !govee.cloudHas(id)) { console.log('[seq] Govee scene skipped for', id, '— not matched to the Govee account; turning it on instead'); return routes['POST /api/device']({ id, patch: { on: true } }, { sess: null }); }
      await govee.cloudScene(govee.cloudHas(sc.dev || id) ? (sc.dev || id) : id, sc.v, !!sc.diy); alexa.setState(id, { on: true }, 45000); push(); return; }
    if (sc.k === 'wled') return routes['POST /api/device']({ id, patch: { on: true, preset: +sc.v } }, { sess: null });
    if (sc.k === 'wledfx') return routes['POST /api/device']({ id, patch: { on: true, effect: +sc.v } }, { sess: null });
    if (sc.k === 'lifx') return routes['POST /api/lifx/effect']({ id, fx: sc.v }, { sess: null });
    if (sc.k === 'look') { const l = (store.config.looks || []).find((x) => x.id === sc.v); if (!l) throw new Error('That saved look is gone'); const pt = Object.assign({}, l.patch), fx = pt.fx; delete pt.fx;
      await routes['POST /api/device']({ id: l.dev, patch: pt }, { sess: null }); if (fx) await routes['POST /api/lifx/effect']({ id: l.dev, fx, color: pt.color }, { sess: null }); }
  },
  alexa: (text) => agent.alexa(null, text), announce: (text, ids) => alexa.announce(text, ids || []), phone: (text) => alexa.phone(text, 'Valu Dash'),
  weather: () => routes['GET /api/weather'](), llm: { url: () => insights.llmUrl(), model: () => agent.aiModel(), bad: (m) => insights.markBad(m) } });
seqs.on('update', () => schedulePush && schedulePush());
// Matter bridges to Alexa / Apple Home / Google Home (devices + sequences), one per smart home
const MatterBridges = require('./matter');
const matter = new MatterBridges({ store, dataDir: DATA, rooms: () => store.layout.rooms || [], devices: () => shown().visible.filter((d) => d.kind !== 'sequence' && !d.mergedInto), sequences: () => seqs.list(),   // hidden, merged and dead devices never go to Alexa / Apple / Google; sequences go as their own switches
  control: (id, patch) => routes['POST /api/device']({ id, patch }, { sess: null }), runSequence: (id, who) => seqs.start(id, who ? 'turned on by ' + who + ' (Matter)' : 'Matter (voice or app)', null, true), stopSequence: (id, who) => seqs.stop(id, who ? 'turned off by ' + who + ' (Matter)' : 'turned off (voice or app)'), seqActive: (id) => seqs.isActive(id) });
// Shopping lists kept the same in Alexa, Google Tasks and Apple Reminders (see server/listsync.js)
const ListSync = require('./listsync');
const listSync = new ListSync({ store,
  alexa: { ready: () => alexa.status.mode === 'live', items: (l) => alexa.listItems(l), add: async (l, text, done) => { await alexa.addListItem(l, text); if (done) { const it = (await alexa.listItems(l)).find((x) => x.text === text); if (it) await alexa.setListItem(l, it.id, { done: true }); return it && it.id; } return null; }, set: (l, id, p) => alexa.setListItem(l, id, p), del: (l, id) => alexa.deleteListItem(l, id) },
  google: { ready: () => !!gcal.cfg().refresh, items: (l) => gcal.taskItems(l), add: (l, t, d) => gcal.taskAdd(l, t, d), set: (l, id, p) => gcal.taskSet(l, id, p), del: (l, id) => gcal.taskDel(l, id) } });
// Hue, Shelly, Nanoleaf and WiZ straight over Wi-Fi (see server/lan.js)
const Lan = require('./lan');
const lan = new Lan(store, () => schedulePush && schedulePush());
// Matter devices Valu Dash pairs and controls itself (see server/matterctl.js)
const MatterDevices = require('./matterctl');
const matterDev = new MatterDevices({ store, lib: () => matter.lib(), onChange: () => schedulePush && schedulePush() });
setTimeout(() => matterDev.startIfNeeded(), 15000);
seqs.on('active', () => setTimeout(() => { try { matter.sync(); } catch (e) { /* not ready */ } }, 100));
seqs.on('update', () => { clearTimeout(matter.rsT); matter.rsT = setTimeout(() => Object.keys(matter.nodes).forEach((e) => matter.resync(e).catch(() => {})), 2000); });
setTimeout(() => matter.startAll().catch((e) => console.log('[matter]', e.message)), 20000);
ai.on('event', (e) => { if (e && e.group) seqs.onCamera({ cam: e.cam, group: e.group }); });
// Notify — alerts (bell + push to browsers and the iPhone app) for camera moments and doors
const Notify = require('./notify');
const isCamId = (id) => cams.all().some((c) => c.id === id) || /^ring:/.test(String(id));
const notify = new Notify({ store, devices: () => shown().visible.concat(shown().hidden), legacyAlexa: () => phoneAlerts(),
  alexaPhone: (text) => (alexa.status.mode === 'live' ? alexa.phone(text, 'Valu Dash') : Promise.resolve()),
  canSee: (username, id) => { const u = users().find((x) => x.username === username); if (!u || expired(u)) return false; if (isCamId(id) && !permsOf(u).includes('live')) return false; const E = eff(u); return !E || !E.devices || E.devices.has(String(id)); } });
ai.on('event', (e) => notify.onCamera(e));
notify.events = () => calendars.view(2).events;
notify.reminders = () => (alexa.status.mode === 'live' ? alexa.reminders() : Promise.resolve([]));
const health = new Health({ store, llm: { url: () => insights.llmUrl(), model: () => agent.aiModel() }, notify, announce: (text, ids) => alexa.announce(text, expandGroups(ids)),
  snapshot: (id) => cams.snapshot(id), dataDir: DATA, camName: (id) => { const c = cams.all().find((x) => x.id === id); return c ? c.name : id; }, email: () => '' });
ai.on('event', (e) => { health.onCamEvent(e).catch(() => {}); });
seqs.notifyLate = (text) => notify.send(null, 'seqlate', { name: text, open: 'sequences', t: Date.now() });   // 0.7.243
{ const mem = { config: {}, saveConfig(p) { Object.assign(this.config, p); } };   // the demo house's own Health, in memory only
  demohub.health = new Health({ store: mem, llm: { url: () => insights.llmUrl(), model: () => agent.aiModel() }, notify: null, announce: null, snapshot: null, dataDir: require('os').tmpdir(), camName: () => 'Kitchen' }); }
agent.food = async (text, ctx) => { const u = (ctx && ctx.sess && ctx.sess.user) || (ctx && ctx.user && ctx.user.username); if (!u) return null; const add = await health.addFood(u, { text }, 'voice'); const c = Math.round(add.reduce((a, x) => a + (x.total.carbs || 0), 0)), k = Math.round(add.reduce((a, x) => a + (x.total.kcal || 0), 0)); return 'Logged ' + add.map((x) => (x.qty !== 1 ? x.qty + ' ' : '') + x.name).join(', ') + (k ? ': about ' + k + ' calories and ' + c + ' grams of carbs.' : '.'); };
notify.on('alert', (a) => { const line = 'event: alert\ndata: ' + JSON.stringify(a) + '\n\n'; clients.forEach((c) => { if (!c.vdUser || ((!a.who.length || a.who.includes(c.vdUser)) && (!a.cam || notify.canSee(c.vdUser, a.cam)))) try { c.write(line); } catch (e) { /* gone */ } }); });
ring.on('event', (e) => { if (e && e.kind === 'ding') seqs.onCamera({ cam: e.cam, group: 'doorbell' }); });
// Live state from Govee lights on the Wi-Fi overrides Amazon's slower view of them.
govee.onOwn = () => push();
govee.cloudPollStart((id, st, hold) => { (govee.lastSt = govee.lastSt || {})[id] = st; const p = { on: st.on }; ['level', 'color', 'kelvin', 'colorMode', 'scene'].forEach((k) => { if (st[k] != null) p[k] = st[k]; }); alexa.setState(id, p, hold); });
govee.onState = (d) => { Object.entries(govee.map()).forEach(([id, mac]) => { if (mac === d.mac && d.state) { const p = { on: d.state.on, level: d.state.level }; ['color', 'kelvin', 'colorMode'].forEach((k) => { if (d.state[k] != null) p[k] = d.state[k]; }); alexa.setState(id, p, 15000); } }); };

// ---------- state ----------
function cameras() {
  return cams.all().map((c) => ({
    id: c.id, name: c.name, type: 'camera', brand: c.brand, kind: c.kind, stream: c.stream, streamSub: c.streamSub || null, streamLive: c.streamLive || null, fast: true,
    snapshot: 'api/cameras/snapshot?id=' + encodeURIComponent(c.id), live: true,
    doorbell: !!c.doorbell || (typeof onvifEv !== 'undefined' && onvifEv.isDoorbell(c.id)), battery: !!c.battery, batteryLevel: c.batteryLevel, wired: !!c.wired, online: c.online !== false,
    light: !!c.light, siren: !!c.siren, talk: !!c.talk || (c.kind === 'ring' && typeof cams.isFast === 'function' && cams.isFast(c.id)),
    record: c.record, recording: c.recording, recError: c.recError, clips: c.clips, canRecord: c.canRecord, detect: c.detect, wiredOverride: c.wiredOverride,
    lastEvent: c.lastEvent || null
  }));
}
function placed(list) {
  const pl = store.layout.placements || {};
  return list.map((d) => { const p = pl[d.id] || {}, o = Object.assign({}, d, p); if (p.label) { o.alexaName = d.name; o.name = p.label; } if (p.as && AS_TYPES[p.as] && (d.type === 'light' || d.type === 'plug')) { o.autoType = d.type; o.type = AS_TYPES[p.as][0]; o.kind = AS_TYPES[p.as][1]; } return o; });
}
// Alexa lists Ring cameras too, but without video. When the hub has the real camera (Ring sign-in or
// added by hand), hide Alexa's copy; otherwise keep it, marked as an Alexa camera.
// Devices the user hid, plus "ghosts" Alexa still lists but that never answer (unless the user un-hid them).
// Valu Dash hands its sequences to Alexa as switches (Matter). Alexa then lists those switches back as its own
// smart-home devices — they are our own echo, not new devices, so they never show up here a second time.
function ownEcho(d) {
  if (!d || !/^sh:/.test(String(d.id))) return false;
  if (/valu\s*dash/i.test(String(d.maker || '') + ' ' + String(d.model || '') + ' ' + String(d.about || ''))) return true;
  const n = String(d.alexaName || d.name || '').trim().toLowerCase();
  if (/^valu dash for (alexa|apple|google)/.test(n)) return true;
  if (d.type !== 'plug' && d.type !== 'switch' && d.type !== 'light') return false;
  let sq = []; try { sq = seqs.list(); } catch (e) { /* not started yet */ }
  return sq.some((x) => String(x.name || '').trim().toLowerCase() === n);
}
// 0.7.214: a WLED controller and the plug that powers it (or a Govee light) are different things — never fold one into
// the other; a plug never folds into a light either. Two copies of the same WLED, light or plug still can.
function isWledDev(d) { return /^wled-/.test(String(d && d.id)) || /wled/i.test(String((d && (d.maker || '')) + ' ' + (d && (d.model || '')))); }
function isPlugDev(d) { return !!d && (d.type === 'plug' || d.type === 'switch' || d.kind === 'plug' || /plug|outlet|socket/i.test(String(d.kind || '') + ' ' + String(d.model || '') + ' ' + String(d.about || '')) || /^H50(8|9)/i.test(String(d.model || ''))); }
function noMerge(a, b) { return isWledDev(a) !== isWledDev(b) || isPlugDev(a) !== isPlugDev(b); }
function shown() {
  const all = placed(mergeCams(alexa.devices().filter((d) => !ownEcho(d)), cameras()).concat(webCams(), wled.devices(), smartthings.devices(), typeof computers !== 'undefined' ? computers.devices() : [], typeof matterDev !== 'undefined' ? matterDev.devices() : [], typeof brands !== 'undefined' ? brands.devices() : [], typeof govee !== 'undefined' ? govee.devices() : [], typeof lan !== 'undefined' ? lan.devices() : [], typeof seqs !== 'undefined' ? seqs.switchDevices() : [])), visible = [], hidden = [];
  // 0.7.191: a camera not put in any room goes in the room with its name ("Garage" camera → Garage room)
  { const RR = store.layout.rooms || []; all.forEach((d) => { if (d.type !== 'camera' || d.room) return; const k = roomKey(d.name); const r = RR.find((x) => roomKey(x.name) === k) || RR.find((x) => roomKey(x.name) && (' ' + k + ' ').includes(' ' + roomKey(x.name) + ' ')); if (r) { d.room = r.id; d.roomGuess = true; } }); }
  all.push(...placed(groupDevices(all)));   // device groups: one switch standing for several devices
  // Alexa doesn't pass on model numbers; Govee lights found on the Wi-Fi do (e.g. H70C1), so use them.
  if (typeof govee !== 'undefined') {
    Object.entries(store.config.goveeCloud || {}).forEach(([id, m]) => { const d = all.find((x) => x.id === id); if (d && m.sku) d.model = m.sku; });
    Object.entries(govee.map()).forEach(([id, mac]) => { const g = govee.found.get(mac), d = all.find((x) => x.id === id); if (g && d && g.sku) { d.model = g.sku; d.lan = true; } });
    // 0.7.188: a light Govee controls is shown as Govee sees it — Alexa calling it "not responding" doesn't matter, Valu Dash doesn't go through Alexa
    all.forEach((d) => { if (!/^gv:/.test(d.id) && (govee.handles(d.id) || govee.cloudHas(d.id))) { d.direct = d.direct || 'govee'; const gs = (govee.lastSt || {})[d.id]; if (d.online === false && (!gs || gs.online !== false)) { d.online = true; if (/reach|respond/i.test(d.note || '')) delete d.note; } } });
  }
  all.forEach((d) => { if (/^wled-/.test(d.id)) { const set = (store.config.wledPlug || {})[d.id]; d.powerPlugSet = set == null ? null : set; const n = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim(); const p = set ? all.find((x) => x.id === set) : null; void n; if (p) d.powerPlug = { id: p.id, name: p.name }; } });
  if (typeof brands !== 'undefined') all.forEach((d) => { const b = !d.brandOwn && brands.owner(d.id); if (b) { d.model = brands.model(d.id) || d.model; d.direct = b; if (d.online === false && /reach|respond/i.test(d.note || '')) { d.online = true; delete d.note; } if (b === 'lifx') d.lifxCaps = brands.map('lifx')[d.id].caps || {}; } });
  // "Same device as…": one light that shows up twice (e.g. once through Govee, once through another app) — keep one, fold the other into it
  const PL = (store.layout && store.layout.placements) || {};
  all.forEach((d) => { const as = PL[d.id] && PL[d.id].sameAs, k = as && as !== d.id && all.find((x) => x.id === as); if (!k || noMerge(d, k)) return;
    d.mergedInto = k.id; k.alt = d.id; k.altMaker = d.maker || ''; k.altModel = d.model || ''; k.altName = d.name; });
  all.forEach((d) => {
    if (d.mergedInto) { const k = all.find((x) => x.id === d.mergedInto); hidden.push({ id: d.id, name: d.name, type: d.type, maker: d.maker || '', room: d.room || null, kind: d.kind, image: d.image, pic: d.pic, why: 'Same device as “' + (k ? k.name : '?') + '” — merged by you' }); return; }
    const ghost = d.online === false && d.type !== 'camera' && !d.direct;
    const hide = d.hidden === true || (d.hidden !== false && (ghost || d.alexaNoVideo));
    if (hide) hidden.push({ id: d.id, name: d.name, type: d.type, maker: d.maker || '', room: d.room || null, kind: d.kind, image: d.image, pic: d.pic, why: d.hidden === true ? 'Hidden by you' : d.alexaNoVideo ? 'Camera that only Alexa lists — no video here (add the camera itself in Cameras → Setup)' : 'Not responding — may be an old device Alexa still lists' });
    else { const pp = pics.picFor(d); if (pp) { d.picOff = pp.off; d.picOn = pp.on; } visible.push(d); }   // same picture as the web page, for the native apps
  });
  return { visible, hidden };
}

// Public webcams (traffic, town, Windy…) shown as cameras: the hub fetches the picture so sites that block
// embedding still work. For a web page we use the picture it advertises (its og:image), refreshed each minute.
const webcamId = (u) => 'web-' + require('crypto').createHash('md5').update(String(u)).digest('hex').slice(0, 10);
function webCams() {
  return (store.config.webcams || []).map((w) => ({ id: webcamId(w.url), name: w.name, type: 'camera', kind: 'webcam', brand: 'web', maker: 'Public camera', online: true,
    snapshot: 'api/webcam/img?id=' + webcamId(w.url), page: w.kind === 'page' ? w.url : '', source: w.url, event: 'Public camera' }));
}
const webImgCache = new Map();
async function webcamImage(id) {
  const w = (store.config.webcams || []).find((x) => webcamId(x.url) === id); if (!w) throw new Error('No such webcam');
  const hit = webImgCache.get(id); if (hit && Date.now() - hit.at < 55e3) return hit;
  const UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' };
  let src = w.url;
  const wm = /windy\.com\/(?:[a-z-]+\/)?webcams\/(\d+)/i.exec(w.url);
  if (wm) src = 'https://imgproxy.windy.com/_/full/plain/current/' + wm[1] + '/original.jpg';
  else if (w.kind === 'page') {
    const r = await fetch(w.url, { headers: UA, signal: AbortSignal.timeout(10000) }); const html = await r.text();
    const m = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)/i.exec(html) || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)/i.exec(html);
    if (!m) throw new Error('That page has no picture to show'); src = new URL(m[1].replace(/&amp;/g, '&'), w.url).href;
  }
  const r2 = await fetch(src + (src.includes('?') ? '&' : '?') + '_=' + Date.now(), { headers: Object.assign({ Referer: w.url }, UA), signal: AbortSignal.timeout(10000) });
  if (!r2.ok) throw new Error('Camera picture unavailable');
  const out = { at: Date.now(), type: r2.headers.get('content-type') || 'image/jpeg', buf: Buffer.from(await r2.arrayBuffer()) };
  webImgCache.set(id, out); return out;
}
// The public map database is busy at times: try the main server, then two mirrors, 25 s each.
async function overpass(q) {
  let last;
  for (const u of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter']) {
    try { const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ValuDash/0.1 (self-hosted home hub)' }, body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(25000) }); if (r.ok) return r; last = r; } catch (e) { last = { ok: false, status: 0, json: async () => ({}) }; }
  }
  return last;
}
function mergeCams(devs, hubCams) {
  const norm = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const have = new Set(hubCams.map((c) => norm(c.name)));
  return devs.filter((d) => d.type !== 'camera' || !have.has(norm(d.name))).map((d) => d.type === 'camera' ? Object.assign({}, d, { brand: 'alexa', stream: '', alexaNoVideo: !/ring/i.test((d.maker || '') + ' ' + (d.model || '')) }) : d).concat(hubCams);   // 0.7.149: a camera that only Alexa lists (Tapo, Wyze… through their Alexa skills) has no video here — hidden unless you show it
}
// ---------- device groups: one switch (and one page) for several devices ----------
function devGroupsCfg() { return (store.config.devGroups || []).filter((g) => g && g.id && Array.isArray(g.ids)); }
function groupDevices(all) {
  return devGroupsCfg().map((g) => {
    const ms = g.ids.map((id) => all.find((d) => d.id === id)).filter(Boolean);
    const lights = ms.filter((d) => d.type === 'light'), onMs = ms.filter((d) => d.on), lv = lights.filter((d) => d.on && d.level != null);
    // A group of only speakers (Echo + Echo Sub…) is a speaker: volume, play/pause, announce — no on/off switch (0.7.117)
    if (ms.length && ms.every((d) => d.type === 'echo')) {
      const pl = ms.find((d) => d.playing), vols = ms.filter((d) => typeof d.volume === 'number'), main = ms.find((d) => !/sub/i.test(d.name || '')) || ms[0];
      return Object.assign({}, main, { id: 'grp:' + g.id, name: g.name, type: 'echo', kind: 'group', speakerGroup: true, on: !!pl, playing: !!pl,
        track: pl ? pl.track : undefined, artist: pl ? pl.artist : undefined, art: pl ? pl.art : undefined, volume: vols.length ? Math.round(vols.reduce((a, d) => a + d.volume, 0) / vols.length) : undefined,
        members: g.ids.slice(), onCount: ms.filter((d) => d.playing).length, total: ms.length, room: g.room || (ms[0] && ms[0].room) || null,
        hideMembers: g.hideMembers !== false, twin: g.twin || '', online: ms.some((d) => d.online !== false), maker: 'Valu Dash speaker group', serial: undefined });
    }
    return { id: 'grp:' + g.id, name: g.name, type: ms.length && lights.length === ms.length ? 'light' : 'switch', kind: 'group', on: onMs.length > 0,
      level: lv.length ? Math.round(lv.reduce((a, d) => a + d.level, 0) / lv.length) : (onMs.length ? 100 : 0), rgb: lights.some((d) => d.rgb), ct: lights.some((d) => d.ct),
      color: (onMs.find((d) => d.color) || {}).color, members: g.ids.slice(), onCount: onMs.length, total: ms.length, room: g.room || (ms[0] && ms[0].room) || null,
      hideMembers: g.hideMembers !== false, set: g.set || {}, twin: g.twin || '', online: true, maker: 'Valu Dash group' };
  });
}
// a Valu Dash group id → its member ids (anything else passes through)
function expandGroups(ids) { const out = []; ids.forEach((id) => { const g = /^grp:/.test(id) && devGroupsCfg().find((x) => 'grp:' + x.id === id); (g ? g.ids : [id]).forEach((m) => { if (!out.includes(m)) out.push(m); }); }); return out; }
async function groupControl(id, patch, ctx) {
  const g = devGroupsCfg().find((x) => 'grp:' + x.id === id); if (!g) throw new Error('That group isn’t there any more');
  const all = shown().visible.concat(shown().hidden), out = { ok: true, done: 0, failed: [] };
  await Promise.all(g.ids.map(async (mid) => {
    const d = all.find((x) => x.id === mid); if (!d || d.type === 'lock' || d.type === 'camera') return;
    const p = {};
    if (patch.on != null && d.type !== 'echo') p.on = !!patch.on;
    if (d.type === 'echo') ['volume', 'playing'].forEach((k) => { if (patch[k] != null) p[k] = patch[k]; });
    if (d.type === 'light') { ['level', 'color', 'ct', 'kelvin', 'effect', 'preset'].forEach((k) => { if (patch[k] != null) p[k] = patch[k]; }); if (patch.on === true && g.set && g.set[mid]) Object.assign(p, g.set[mid], { on: true }); }
    if (!Object.keys(p).length) return;
    try { await routes['POST /api/device']({ id: mid, patch: p }, ctx); out.done++; } catch (e) { out.failed.push(d.name + ': ' + e.message); }
  }));
  if (out.failed.length) out.ok = out.done > 0;
  return out;
}
function state() {
  // Your real house always shows. If Amazon is reconnecting (or its sign-in expired), every other device — SmartThings, Govee,
  // cameras, Matter, groups — still shows and works; only a hub that was never set up shows the sample house.
  const live = alexa.status.mode === 'live', sh = shown();
  const never = !live && alexa.status.mode === 'demo' && !sh.visible.length && !sh.hidden.length && !(store.layout.rooms || []).length;
  return {
    connection: alexa.status,
    demo: never,
    rooms: store.layout.rooms || [],
    images: store.layout.images || {},
    hubVersion: require('../package.json').version, devices: sh.visible, hiddenDevices: sh.hidden, devGroups: devGroupsCfg(),
    cameras: placed(cameras()),
    satellites: sats().map((x) => ({ id: x.id, name: x.name, room: x.room || null, online: !!x.seen && Date.now() - x.seen < 120e3, volume: satSettings(x).volume, muted: !!x.muted })),   // 0.7.169: voice speakers show in their room
    routines: live ? alexa.routineList() : [],
    skills: [],
    skillsNote: 'Amazon does not expose your enabled-skills list through the device API, so skills are not listed yet. Routines that use skills still run from here.',
    ring: ring.status,
    camStatus: cams.status(),
    alerts: ring.events.slice(0, 20),
    seqDevs: (() => { try { const on = new Set(sh.visible.map((d) => d.id)); return seqs.switchDevices(true).filter((d) => !on.has(d.id)).map((d) => Object.assign(d, { room: null, favOnly: true })); } catch (e) { return []; } })(),   // 0.7.214: every sequence can be a favourite
    panelUrl: `http://${IP}:${PORT}`,
    ai: ai.info(),
    location: loc().name, homeName: store.config.homeName || 'My Home', webcams: store.config.webcams || [], houseModel: store.config.houseModel || null, calendar: calendars.view(30),
    newsFeed: feed()
  };
}

// ---------- live updates (Server-Sent Events) ----------
const clients = new Set();
function onlineClients() { const o = new Set(); for (const res of clients) if (res.vdClient) o.add(res.vdClient); return o; }
// Tell every app and browser this person is signed in on (the native apps listen for these)
function pushUser(user, event, data) { const m = 'event: ' + event + '\ndata: ' + JSON.stringify(data || {}) + '\n\n'; for (const res of clients) if (res.vdUser === user) res.write(m); }
function pushPrefs(cid, prefs) { const m = 'event: prefs\ndata: ' + JSON.stringify(prefs) + '\n\n'; for (const res of clients) if (res.vdClient === cid) res.write(m); }
// 0.7.190: a WLED controller that gets its power from a smart plug ("Basement LED 1" WLED on the "Basement LED 1" Govee plug).
// Set in the light's panel, or found by name: a plug with the same name as the light.
function wledPlugOf(id) {
  const set = (store.config.wledPlug || {})[id]; if (set === '') return null;
  const all = shown().visible.concat(shown().hidden), me = all.find((x) => x.id === id); if (!me) return null;
  // 0.7.222: only a plug you picked in the light's panel — never guessed from a matching name (a WLED and a Govee plug
  // called alike are two separate things; the guess switched Basement LED 2 on)
  return set ? (all.find((x) => x.id === set) || null) : null;
}
async function wledPowerUp(id, ctx) {
  if (((wled.live[id] || {}).st)) return;                     // answering: nothing to do
  const w = wled.list().find((x) => x.id === id), plug = wledPlugOf(id); if (!w || !plug) return;
  console.log('[wled]', w.name, 'has no power — turning on', plug.name, 'first');
  if (!plug.on) await routes['POST /api/device']({ id: plug.id, patch: { on: true } }, ctx);
  for (let t = Date.now(); Date.now() - t < 45e3;) {          // WLED boots and joins Wi-Fi in ~5–20 s
    await new Promise((r) => setTimeout(r, 2000));
    try { const s = await wled.get(w.ip, '/json/state', 2000); if (s) { wled.live[id] = { key: null, st: s, at: Date.now() }; return; } } catch (e) { /* still starting */ }
  }
  throw new Error(w.name + ' didn’t come up within 45 s after turning on ' + plug.name + ' — is that the plug it’s on?');
}
// 0.7.191: two rooms with the same name ("Garage" twice) are one room — devices, cameras, groups, speakers and
// sequences in the copy move to the first one, and the copy goes. Runs at start and after every room change.
function roomKey(n) { return String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function mergeDupRooms() {
  const L = store.layout || {}, R = L.rooms || [], keep = {}, map = {};
  R.forEach((r) => { const k = roomKey(r.name); if (!k) return; if (keep[k]) map[r.id] = keep[k].id; else keep[k] = r; });
  const ids = Object.keys(map); if (!ids.length) return 0;
  ids.forEach((from) => { const a = keep[roomKey(R.find((r) => r.id === from).name)], b = R.find((r) => r.id === from);
    ['rts', 'seqs'].forEach((f) => { if (Array.isArray(b[f])) a[f] = Array.from(new Set((a[f] || []).concat(b[f]))); });
    if (!a.icon && b.icon) a.icon = b.icon; });
  const to = (x) => map[x] || x;
  Object.values(L.placements || {}).forEach((p) => { if (p && map[p.room]) p.room = map[p.room]; });
  L.rooms = R.filter((r) => !map[r.id]); store.saveLayout(L);
  const gs = (store.config.devGroups || []).map((g) => (map[g.room] ? Object.assign({}, g, { room: to(g.room) }) : g)); store.saveConfig({ devGroups: gs });
  store.saveConfig({ satellites: (store.config.satellites || []).map((x) => (map[x.room] ? Object.assign({}, x, { room: to(x.room) }) : x)) });
  store.saveConfig({ sequences: (store.config.sequences || []).map((x) => (map[x.room] ? Object.assign({}, x, { room: to(x.room) }) : x)) });
  console.log('[rooms] merged ' + ids.length + ' room(s) that had the same name as another: ' + ids.map((i) => i + ' → ' + map[i]).join(', '));
  return ids.length;
}
function push() {
  const st = state(), msg = 'data: ' + JSON.stringify(st) + '\n\n';
  for (const res of clients) { const u = res.vdUser && users().find((x) => x.username === res.vdUser); res.write(limits(u) ? 'data: ' + JSON.stringify(scopeState(st, u)) + '\n\n' : msg); }
  clearTimeout(push.mt); push.mt = setTimeout(() => { try { matter.sync(); } catch (e) { /* bridges not ready */ } }, 300);
  try { const all = shown().visible.concat(shown().hidden); notify.onDevices(all); seqs.watchActive(); } catch (e) { /* not ready */ }   // keep Alexa / Apple Home / Google up to date
}
let pushTimer = null;
const schedulePush = () => { clearTimeout(pushTimer); pushTimer = setTimeout(push, 150); };
alexa.on('update', schedulePush);
ring.on('update', () => { cams.writeConfigIfChanged(); schedulePush(); });
cams.on('update', () => { ai.sync(); homekit.sync(); schedulePush(); });
ai.on('update', schedulePush);
// ---------- phone alerts through the Alexa app (reminders, broadcasts, camera detections) ----------
const phoneAlerts = () => Object.assign({ person: true, package: true, doorbell: true, animal: false, vehicle: false, reminders: true }, store.config.phoneAlerts || {});
setInterval(() => {
  const q = store.config.phoneQueue || []; if (!q.length || alexa.status.mode !== 'live') return;
  const due = q.filter((x) => x.at <= Date.now() + 15000), rest = q.filter((x) => x.at > Date.now() + 15000);
  if (!due.length) return;
  store.saveConfig({ phoneQueue: rest });
  due.filter((x) => Date.now() - x.at < 30 * 60e3).forEach((x) => alexa.phone(x.text, x.title).catch((e) => console.log('[phone]', e.message)));
}, 15000);
const phoneLast = {};
function phoneCam(cam, group, label) {
  const a = phoneAlerts(); if (!a[group] || alexa.status.mode !== 'live') return;
  const k = cam + ':' + group; if (Date.now() - (phoneLast[k] || 0) < 90e3) return; phoneLast[k] = Date.now();
  const d = shown().visible.find((x) => x.id === cam); const where = d ? d.name : 'a camera';
  alexa.phone(label + ' at ' + where, 'Camera').catch((e) => console.log('[phone]', e.message));
}
// (camera alerts to the Alexa app now go through Notify rules)


// New detections go straight to every screen (toast + activity), and into the event log for search.
ai.on('event', (ev) => { const line = 'event: detection\ndata: ' + JSON.stringify(ev) + '\n\n'; clients.forEach((c) => { try { c.write(line); } catch (e) { /* gone */ } }); });

// ---------- http ----------
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN', 'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)' };
function send(res, code, obj) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, SEC));
  res.end(JSON.stringify(obj));
}
function body(req, limit) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > (limit || 12e6)) { reject(new Error('Too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Bad JSON')); } });
  });
}

const key0 = (req, url) => req.method + ' ' + url.pathname;
const ascii = (t) => t == null ? t : String(t).replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/°/g, ' deg').replace(/[^\x20-\x7E\n]/g, '').replace(/ {2,}/g, ' ').trim();
const satOut = (r) => ({ heard: ascii(r.heard), reply: ascii(r.reply), display: r.display ? { tile: r.display.tile, title: ascii(r.display.title), value: ascii(r.display.value), sub: ascii(r.display.sub), action: r.display.action, id: r.display.id } : null, audio: r.audio ? '/' + r.audio.replace('api/voice/clip', 'api/sat/clip') : null, ms: r.ms || null });
function rawBody(req, limit) {
  return new Promise((resolve, reject) => { const parts = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('Too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts))); req.on('error', reject); });
}
// ---------- Voice speakers (ESP32 satellites): each has its own token, acts as one person, lives in a room ----------
const sats = () => store.config.satellites || [];
const satByToken = (t) => { const h = sha(String(t || '')); return t ? sats().find((x) => x.tok === h) : null; };
const SAT_DEF = { wake: null, volume: 70, sense: 2, led: 60, screen: 'dim', speak: true, chime: true };
const satSettings = (x) => Object.assign({}, SAT_DEF, x.settings || {});
const satEff = (x) => { let me = { voice: null, mix: {} }; try { me = voice.forUser(x.user); } catch (e) { /* voice not ready */ } return { voice: x.voice || me.voice, mix: Object.assign({}, me.mix, x.mix || {}) }; };
const satPublic = (x) => ({ id: x.id, name: x.name, room: x.room || null, user: x.user, created: x.created, seen: x.seen || null, ip: x.ip || null, fw: x.fw || null, said: x.said || null, voice: satEff(x).voice, mix: satEff(x).mix, settings: satSettings(x), wakes: x.wakes || [], muted: !!x.muted });
function satSave(list) { store.saveConfig({ satellites: list }); }
// New speakers find the hub themselves (UDP broadcast "VALU-SPEAKER?" on 47899 → the hub answers with its port), then show a
// 6-digit code on their screen and wait here until someone types that code in Settings → AI → Voice speakers (0.7.134).
// Things for a speaker to play (a reply sent from Talk to Dash, …): the speaker asks with GET /api/sat/wait (held open up to
// 25 s) or gets them in its hello reply. Each item: { clip: id of a WAV in voice.clip(), text, t }. Kept 2 minutes.
const SAT_Q = new Map(), SAT_W = new Map();
function satQueue(id, item) { const q = (SAT_Q.get(id) || []).filter((x) => Date.now() - x.t < 120e3); q.push(item); SAT_Q.set(id, q.slice(-5)); const w = SAT_W.get(id); if (w) { SAT_W.delete(id); w.forEach((f) => f()); } }
function satTake(id) { const q = (SAT_Q.get(id) || []).filter((x) => Date.now() - x.t < 120e3); SAT_Q.delete(id); return q.length ? q.map((x) => ({ clip: x.clip, text: x.text })) : null; }
const SAT_PEND = new Map();   // mac → { mac, code, fw, ip, seen, got: { token } }
const satPending = () => { const now = Date.now(); for (const [k, v] of SAT_PEND) if (now - v.seen > 15 * 60e3) SAT_PEND.delete(k); return [...SAT_PEND.values()].filter((v) => !v.got).map((v) => ({ mac: v.mac, ip: v.ip, fw: v.fw, seen: v.seen, code: v.code })); };   // admins see the code to compare with the speaker's screen
try {
  const disc = require('dgram').createSocket({ type: 'udp4', reuseAddr: true });
  disc.on('message', (m, r) => { if (!/^VALU-SPEAKER\?/.test(String(m))) return; const out = Buffer.from(JSON.stringify({ valu: 1, port: PORT, name: store.config.homeName || 'Valu Dash' })); disc.send(out, r.port, r.address); });
  disc.on('error', (e) => console.log('[sat] discovery off:', e.message));
  disc.bind(Number(process.env.VALU_SAT_PORT) || 47899);
} catch (e) { console.log('[sat] discovery off:', e.message); }

// ---------- widgets: weather (Open-Meteo, no key) + news (any RSS feed) ----------
const cache = {};
async function cached(key, ms, fn) {
  const c = cache[key];
  if (c && Date.now() - c.t < ms) return c.v;
  const v = await fn(); cache[key] = { t: Date.now(), v }; return v;
}
const loc = () => store.config.location || { name: 'Washington, DC', lat: 38.9072, lon: -77.0369 };
const feed = () => store.config.newsFeed || 'https://feeds.npr.org/1001/rss.xml';
function tag(xml, name) {
  const m = new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i').exec(xml);
  if (!m) return '';
  return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (x, n) => String.fromCharCode(+n)).trim();
}

const dist = (a, b, c, d) => { const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return 3958.8 * 2 * Math.asin(Math.sqrt(x)); };
const PLACE_CATS = {
  food: { name: 'Restaurants', q: ['amenity=restaurant', 'amenity=fast_food'] },
  coffee: { name: 'Coffee & bakeries', q: ['amenity=cafe', 'shop=bakery'] },
  grocery: { name: 'Groceries', q: ['shop=supermarket', 'shop=convenience'] },
  pharmacy: { name: 'Pharmacies', q: ['amenity=pharmacy'] },
  health: { name: 'Doctors & urgent care', q: ['amenity=hospital', 'amenity=clinic', 'amenity=doctors', 'healthcare=urgent_care'] },
  gas: { name: 'Gas & charging', q: ['amenity=fuel', 'amenity=charging_station'] },
  auto: { name: 'Auto repair', q: ['shop=car_repair', 'shop=tyres'] },
  hardware: { name: 'Hardware & home', q: ['shop=hardware', 'shop=doityourself', 'shop=electronics'] },
  trades: { name: 'Plumbers, electricians & HVAC', q: ['craft=plumber', 'craft=electrician', 'craft=hvac', 'craft=roofer', 'craft=carpenter'] },
  pets: { name: 'Vets & pets', q: ['amenity=veterinary', 'shop=pet'] },
  banks: { name: 'Banks & ATMs', q: ['amenity=bank', 'amenity=atm'] },
  post: { name: 'Post & shipping', q: ['amenity=post_office', 'shop=copyshop'] },
  safety: { name: 'Police & fire', q: ['amenity=police', 'amenity=fire_station'] },
  parks: { name: 'Parks & fun', q: ['leisure=park', 'tourism=attraction', 'amenity=cinema'] },
  worship: { name: 'Places of worship', q: ['amenity=place_of_worship'] }
};

// ---------- accounts, screens (clients) and sessions ----------
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const users = () => store.config.users || [];
function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') }; }
function checkPw(u, pw) { try { return crypto.timingSafeEqual(crypto.scryptSync(String(pw), u.salt, 64), Buffer.from(u.hash, 'hex')); } catch (e) { return false; } }
function cookies(req) { const o = {}; (req.headers.cookie || '').split(';').forEach((c) => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
function getSession(req) {
  const auth = req.headers.authorization || '';
  const tok = /^Bearer\s+(.+)$/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : cookies(req).vd_session;
  if (!tok) return null;
  const s = store.sessions[sha(tok)];
  if (s && s.demo) return demohub.enabled() ? Object.assign({ key: sha(tok) }, s) : null;   // App Review demo sign-in
  if (!s || !users().some((u) => u.username === s.user)) return null;
  return Object.assign({ key: sha(tok) }, s);
}
function startSession(ctx, username, clientName, clientId) {
  const clients = store.config.clients || {};
  let cid = clientId && clients[clientId] ? clientId : crypto.randomBytes(8).toString('hex');
  if (!clients[cid]) clients[cid] = { name: String(clientName || 'Screen').slice(0, 40), prefs: {}, created: Date.now() };
  else if (clientName) clients[cid].name = String(clientName).slice(0, 40);
  clients[cid].lastSeen = Date.now(); clients[cid].user = username;
  store.saveConfig({ clients });
  const token = crypto.randomBytes(32).toString('hex');
  store.sessions[sha(token)] = { user: username, client: cid, created: Date.now() };
  store.saveSessions();
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  ctx.res.setHeader('Set-Cookie', `vd_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
  return { clientId: cid, token: ctx.wantToken ? token : undefined };   // token only for apps that ask (Android later)
}
// ---------- two-step sign-in (optional, per person): authenticator-app codes, 8 recovery codes, "remember this device" for 30 days ----------
const has2fa = (u) => !!(u && u.totp && u.totp.on && u.totp.secret);
function trusted2fa(ctx, u) {
  const t = cookies(ctx.req).vd_trust; if (!t || !u.totp || !Array.isArray(u.totp.trust)) return false;
  const h = sha(t); return u.totp.trust.some((x) => x.h === h && x.exp > Date.now());
}
// returns null when the code is fine, otherwise what to tell the person
function check2fa(ctx, u, b) {
  if (!has2fa(u) || trusted2fa(ctx, u)) return null;
  const c = String(b.code || '').trim(); if (!c) return { ok: false, need2fa: true };
  const list = users(), me = list.find((x) => x.username === u.username), T = me.totp;
  const step = TOTP.verify(T.secret, c, T.last);
  if (step) { T.last = step; }
  else {
    const h = sha(c.toLowerCase().replace(/\s/g, '')), i = (T.recovery || []).indexOf(h);
    if (i < 0) { failed(ctx.ip); throw new Error('That code isn’t right — use the newest 6-digit code from your authenticator app, or a recovery code'); }
    T.recovery.splice(i, 1);   // a recovery code works once
  }
  if (b.remember) {
    const tok = crypto.randomBytes(24).toString('hex'); T.trust = (T.trust || []).filter((x) => x.exp > Date.now()).slice(-9).concat([{ h: sha(tok), exp: Date.now() + 30 * 864e5, name: String(b.clientName || 'Screen').slice(0, 40) }]);
    ctx.trustCookie = `vd_trust=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}` + (ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
  }
  store.saveConfig({ users: list }); return null;
}
function addCookie(res, c) { if (!c) return; const h = res.getHeader('Set-Cookie'); res.setHeader('Set-Cookie', (Array.isArray(h) ? h : h ? [h] : []).concat([c])); }
const fails = new Map();
function throttle(ip) {
  const f = fails.get(ip);
  if (f && f.n >= 5 && Date.now() - f.t < 15 * 60e3) throw new Error('Too many wrong passwords — try again in 15 minutes');
}
function failed(ip) { const f = fails.get(ip) || { n: 0, t: 0 }; if (Date.now() - f.t > 15 * 60e3) f.n = 0; f.n++; f.t = Date.now(); fails.set(ip, f); }
// the address the browser used (https behind the house's web proxy), for links back to the hub
function pubOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || (IP + ':' + PORT)).split(',')[0].trim();
  return proto + '://' + host;
}
/* Amazon sign-in, through the hub's own address: /amazon-signin/… is passed to the sign-in helper (its own port, which isn't
   reachable from outside), and every link it hands back is rewritten to come back here. Owners/admins only. */
function amazonSignin(req, res, url, sess) {
  if (!sess || !can(sess, 'admin')) { res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:17px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;padding:30px">Sign in to Valu Dash as the owner first, then open the Amazon sign-in again from Settings.</body>'); }
  const pub = pubOrigin(req) + '/amazon-signin/', inner = 'http://' + alexa.ip + ':' + LOGIN_PORT + '/';
  const swap = (t, a, b) => t.split(a).join(b);
  const outward = (t) => { [[inner, pub], [inner.replace(/\//g, '\\/'), pub.replace(/\//g, '\\/')], ['//' + alexa.ip + ':' + LOGIN_PORT + '/', '//' + pub.replace(/^https?:\/\//, '')]].forEach(([a, b]) => { t = swap(t, a, b); }); return t; };
  const inward = (t) => swap(String(t || ''), pub, inner);
  const sub = url.pathname.slice('/amazon-signin'.length) || '/';
  const headers = Object.assign({}, req.headers, { host: alexa.ip + ':' + LOGIN_PORT, 'accept-encoding': 'identity' });
  ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip'].forEach((k) => delete headers[k]);
  if (headers.referer) headers.referer = inward(headers.referer); if (headers.origin) headers.origin = inward(headers.origin + '/').replace(/\/$/, '');
  // don't hand the hub's own sign-in cookie to the helper
  if (headers.cookie) headers.cookie = headers.cookie.split(/;\s*/).filter((c) => !/^vd_(session|trust)=/.test(c)).join('; ');
  const up = http.request({ host: '127.0.0.1', port: LOGIN_PORT, path: sub + url.search, method: req.method, headers }, (pr) => {
    const h = Object.assign({}, pr.headers);
    if (h.location) h.location = outward(h.location);
    if (h['set-cookie']) h['set-cookie'] = [].concat(h['set-cookie']).map((c) => c.replace(/;\s*domain=[^;]*/ig, ''));
    delete h['content-security-policy']; delete h['strict-transport-security'];
    const type = String(h['content-type'] || '');
    if (!/text\/|javascript|json|xml/.test(type)) { res.writeHead(pr.statusCode, h); return pr.pipe(res); }
    const parts = []; pr.on('data', (c) => parts.push(c)); pr.on('end', () => {
      const out = Buffer.from(outward(Buffer.concat(parts).toString('utf8')), 'utf8');
      delete h['content-encoding']; delete h['transfer-encoding']; h['content-length'] = out.length; res.writeHead(pr.statusCode, h); res.end(out);
    });
  });
  up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:17px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;padding:30px">The Amazon sign-in isn’t running. Go back to Valu Dash → Settings → Amazon account and press <b>Sign in to Amazon</b> again.</body>'); } });
  req.pipe(up);
}
function hostOf(req) {
  const h = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return h && !/^(localhost|127\.0\.0\.1)$/.test(h) ? h : IP;
}
function clientIp(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!isHome(peer)) return peer;   // came straight from the Internet: never trust forwarded headers
  // the LAST address is the one our own proxy (Apache / nginx) added; earlier ones can be faked by the sender
  const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean).pop();
  return String(fwd || peer).replace(/^::ffff:/, '');
}
// LAN, loopback, Docker networks and Tailscale (100.64.0.0/10) count as "home"
const isHome = (ip) => !ip || ip === '::1' || /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(fc|fd|fe80)/i.test(ip);
// Roles, like Apple Home's people & permissions. Each user gets a role; the owner can fine-tune any user's switches.
const PERMS = {
  control: 'Control lights, plugs, locks, thermostats and TVs',
  broadcast: 'Send broadcasts and ask Alexa',
  live: 'Watch live cameras',
  playback: 'Play back recordings',
  export: 'Export and download clips',
  deleteFootage: 'Delete recordings',
  manage: 'Add or remove devices, cameras and rooms',
  admin: 'Settings, accounts and remote access',
  remote: 'Sign in from outside the home network'
};
const ROLES = {
  owner: Object.keys(PERMS),
  admin: Object.keys(PERMS),
  member: ['control', 'broadcast', 'live', 'playback', 'export', 'deleteFootage', 'manage', 'remote'],   // 0.7.226 (Daniel): everything except the app's main settings
  resident: ['control', 'broadcast', 'live'],
  viewer: ['live'],
  guest: ['control']
};
// Guests (and anyone the owner limits): only the devices / routines picked for them, until an end date.
// What a limited person may use: their guest group's devices/routines plus anything added just for them.
function eff(u) {
  if (!u || roleOf(u) === 'owner') return null;
  const g = u.group && (store.config.guestGroups || []).find((x) => x.id === u.group);
  if (!g && !Array.isArray(u.allowDevices) && !Array.isArray(u.allowRoutines) && roleOf(u) !== 'guest') return null;
  const dv = new Set([].concat(g ? g.devices || [] : [], u.allowDevices || [])), rt = new Set([].concat(g ? g.routines || [] : [], u.allowRoutines || []));
  return { devices: g || Array.isArray(u.allowDevices) || roleOf(u) === 'guest' ? dv : null, routines: rt };
}
const limits = (u) => !!eff(u);
const expired = (u) => !!(u && u.expires && Date.now() > u.expires);
function scopeState(st, u) {
  const E = eff(u); if (!E) return st;
  const out = Object.assign({}, st);
  if (E.devices) { out.devices = (st.devices || []).filter((d) => E.devices.has(d.id)); out.hiddenDevices = []; const rs = new Set(out.devices.map((d) => d.room)); out.rooms = (st.rooms || []).filter((r) => rs.has(r.id)); }
  out.routines = (st.routines || []).filter((r) => E.routines.has(r.id));
  return out;
}
const mayDevice = (ctx, id) => { const E = eff(userOf(ctx.sess)); return !E || !E.devices || E.devices.has(String(id)); };
const mayRoutine = (ctx, id) => { const E = eff(userOf(ctx.sess)); return !E || E.routines.has(String(id)); };
const roleOf = (u) => (u && (u.role || (u.admin ? 'owner' : 'member'))) || 'viewer';
const permsOf = (u) => (u && Array.isArray(u.perms) ? u.perms : ROLES[roleOf(u)] || []);
const userOf = (sess) => sess && users().find((x) => x.username === sess.user);
const can = (sess, p) => permsOf(userOf(sess)).includes(p);
// Which permission each route needs (anything not listed only needs a signed-in user).
const NEED = {
  'POST /api/device': 'control', 'POST /api/brands/match': 'manage', 'POST /api/brands/blink': 'manage', 'POST /api/brands/power': 'manage', 'GET /api/bookmarks': 'playback', 'POST /api/bookmarks/add': 'playback', 'POST /api/bookmarks/remove': 'playback', 'POST /api/ai/ignore': 'manage', 'POST /api/ai/ignore-clear': 'manage', 'POST /api/routine': 'control', 'POST /api/cameras/light': 'control', 'POST /api/cameras/siren': 'control',
  'POST /api/announce': 'broadcast', 'POST /api/talk/broadcast': 'broadcast', 'GET /api/talk/targets': 'broadcast', 'GET /api/matter': 'admin', 'POST /api/matter/on': 'admin', 'POST /api/matter/bridge': 'admin', 'POST /api/matter/pick': 'admin', 'POST /api/matter/picks': 'admin', 'POST /api/matter/known': 'admin', 'POST /api/matter/reset': 'admin', 'POST /api/matter/qr': 'admin', 'GET /api/matter/devices': 'manage', 'GET /api/lan': 'manage', 'GET /api/listsync': 'manage', 'POST /api/listsync/group': 'manage', 'POST /api/listsync/remove': 'manage', 'POST /api/listsync/now': 'control', 'POST /api/listsync/add': 'control', 'POST /api/listsync/apple': 'control', 'POST /api/listsync/apple-done': 'control', 'GET /api/listsync/apple-groups': 'control', 'POST /api/lan/scan': 'manage', 'POST /api/lan/hue/pair': 'manage', 'POST /api/lan/hue/forget': 'manage', 'POST /api/lan/nanoleaf/pair': 'manage', 'POST /api/lan/nanoleaf/forget': 'manage', 'POST /api/lan/rename': 'manage', 'POST /api/matter/pair': 'manage', 'POST /api/matter/unpair': 'manage', 'POST /api/matter/rename': 'manage', 'GET /api/sequences': 'control', 'GET /api/sequences/audit': 'control', 'POST /api/sequences/run': 'control', 'POST /api/sequences/stop': 'control', 'GET /api/computers': 'admin', 'POST /api/computers/save': 'admin', 'POST /api/computers/remove': 'admin', 'POST /api/computers/find': 'admin', 'POST /api/computers/test': 'admin', 'POST /api/computers/power': 'control', 'GET /api/notify': 'live', 'POST /api/notify/rule': 'manage', 'POST /api/notify/cam': 'manage', 'POST /api/notify/rule/remove': 'manage', 'POST /api/notify/apns': 'admin', 'POST /api/notify/clear': 'admin', 'POST /api/notify/test': 'live', 'POST /api/sequences/check': 'control', 'POST /api/sequences/save': 'manage', 'POST /api/sequences/remove': 'manage', 'POST /api/sequences/on': 'manage', 'POST /api/sequences/build': 'manage', 'POST /api/phone': 'broadcast', 'GET /api/insights': 'control', 'GET /api/llm': 'control', 'POST /api/llm/pull': 'admin', 'POST /api/llm/report': 'control', 'POST /api/insights/settings': 'admin', 'GET /api/schedules': 'control', 'POST /api/schedules/save': 'manage', 'POST /api/schedules/remove': 'manage', 'POST /api/cameras/ptz': 'control', 'POST /api/cameras/ptzinfo': 'live', 'POST /api/phonealerts': 'manage', 'GET /api/phonealerts': 'control', 'POST /api/command': 'broadcast', 'POST /api/agent': 'control', 'GET /api/voice': 'control', 'GET /api/voice/voices': 'control', 'POST /api/voice/turn': 'control', 'POST /api/voice/say': 'control', 'POST /api/voice/settings': 'control', 'GET /api/satellites': 'manage', 'POST /api/satellites/add': 'admin', 'POST /api/satellites/save': 'admin', 'POST /api/satellites/token': 'admin', 'POST /api/satellites/remove': 'admin', 'POST /api/satellites/claim': 'admin', 'POST /api/satellites/test': 'manage', 'POST /api/satellites/scan': 'manage',
  'POST /api/cameras/live': 'live', 'GET /api/cameras/snapshot': 'live', 'CAM': 'live',
  'POST /api/recordings/days': 'playback', 'POST /api/recordings/list': 'playback', 'POST /api/recordings/protected': 'playback', 'POST /api/recordings/protect': 'export', 'POST /api/recordings/unprotect': 'export', 'POST /api/recordings/reindex': 'admin', 'GET /api/recordings/play': 'playback',
  'POST /api/recordings/export': 'export', 'POST /api/recordings/exportset': 'export', 'GET /api/recordings/setzip': 'export', 'POST /api/recordings/offset': 'playback', 'POST /api/recordings/probe': 'playback', 'POST /api/recordings/prepare': 'playback', 'GET /api/recordings/download': 'export', 'POST /api/clips/start': 'export', 'POST /api/clips/stop': 'export',
  'POST /api/recordings/vodlog': 'playback', 'POST /api/recordings/replay': 'playback', 'POST /api/recordings/replay/stop': 'playback', 'POST /api/recordings/delete': 'deleteFootage', 'POST /api/recordings/wipe': 'deleteFootage', 'POST /api/search': 'playback', 'POST /api/smartsearch': 'playback', 'GET /api/clip': 'playback', 'POST /api/clip/install': 'admin', 'POST /api/clip/reindex': 'admin', 'POST /api/recordings/paths': 'playback', 'POST /api/report': 'playback', 'POST /api/recordings/calendar': 'playback', 'POST /api/recordings/day': 'playback', 'GET /api/events/pic': 'playback', 'GET /api/webcam/img': 'live', 'POST /api/ai': 'admin', 'GET /api/homekit': 'admin', 'POST /api/lists/add': 'control', 'POST /api/lists/default': 'manage', 'POST /api/reminders/add': 'control', 'POST /api/reminders/remove': 'control', 'POST /api/lists/set': 'control', 'POST /api/lists/remove': 'control', 'POST /api/lists/suggest-hide': 'control', 'POST /api/geo/suggest': 'admin', 'GET /api/debug/alexa': 'admin', 'POST /api/homekit': 'admin', 'POST /api/homekit/camera': 'admin', 'POST /api/homekit/reset': 'admin', 'POST /api/restore': 'admin',
  'GET /api/health': 'control', 'POST /api/health/profile': 'control', 'POST /api/health/plan': 'control', 'POST /api/health/log': 'control', 'POST /api/health/weight': 'control', 'GET /api/health/video': 'control', 'POST /api/health/med': 'control', 'POST /api/health/take': 'control', 'POST /api/health/apple': 'control', 'GET /api/health/coach': 'control', 'POST /api/health/food': 'control', 'POST /api/health/food/edit': 'control', 'GET /api/health/day': 'control', 'POST /api/health/food/lookup': 'control', 'POST /api/health/claim': 'control', 'POST /api/health/report': 'control', 'GET /api/health/mail': 'admin', 'POST /api/health/mail': 'admin', 'GET /api/health/vision': 'control', 'POST /api/health/vision': 'admin',
  'POST /api/layout': 'manage', 'POST /api/rooms/rename': 'manage', 'POST /api/rooms/order': 'manage', 'POST /api/rooms/add': 'manage', 'POST /api/device/hide': 'manage', 'POST /api/device/same': 'manage', 'POST /api/device/pics-reset': 'manage', 'POST /api/device/look': 'control', 'POST /api/tv/status': 'control', 'POST /api/music': 'control', 'POST /api/beta/speaker-group': 'admin', 'GET /api/media': 'control', 'GET /api/media/amazon-playlists': 'control', 'POST /api/media/cmd': 'control', 'POST /api/tv/key': 'control', 'POST /api/tv/sleep': 'control', 'POST /api/tv/app': 'control', 'POST /api/tv/type': 'control', 'POST /api/tv/connect': 'manage', 'POST /api/tv/forget': 'manage', 'POST /api/fetch-image': 'control', 'POST /api/photosearch': 'control', 'POST /api/image/reset-auto': 'manage', 'GET /api/wled': 'manage', 'POST /api/wled/add': 'manage', 'POST /api/wled/plug': 'manage', 'POST /api/wled/scan': 'manage', 'POST /api/wled/remove': 'manage', 'POST /api/wled/details': 'control', 'POST /api/calendars/add': 'control', 'POST /api/homeicon': 'control', 'POST /api/calendars/remove': 'control', 'POST /api/calendars/update': 'control', 'POST /api/calendars/refresh': 'control', 'GET /api/gcal': 'manage', 'GET /api/st': 'manage', 'POST /api/st/client': 'admin', 'POST /api/st/auth': 'admin', 'POST /api/st/token': 'admin', 'POST /api/st/easy': 'admin', 'POST /api/st/refresh': 'manage', 'POST /api/st/disconnect': 'admin', 'GET /api/looks': 'control', 'GET /api/spotify': 'control', 'POST /api/spotify/client': 'admin', 'POST /api/spotify/auth': 'control', 'POST /api/spotify/finish': 'control', 'POST /api/spotify/signout': 'control', 'GET /api/spotify/playlists': 'control', 'GET /api/spotify/now': 'control', 'POST /api/spotify/tracks': 'control', 'POST /api/spotify/cmd': 'control', 'POST /api/spotify/play': 'control', 'POST /api/spotify/share': 'admin', 'GET /api/me/music': 'control', 'POST /api/me/music': 'control', 'POST /api/looks/save': 'control', 'POST /api/looks/remove': 'control', 'POST /api/gcal/client': 'admin', 'POST /api/gcal/auth': 'admin', 'POST /api/gcal/finish': 'admin', 'POST /api/gcal/pick': 'manage', 'POST /api/gcal/disconnect': 'admin', 'POST /api/gcal/event': 'control', 'POST /api/cameras/add': 'manage', 'POST /api/cameras/addmany': 'manage', 'POST /api/cameras/wyze/signin': 'manage', 'POST /api/cameras/wyze/list': 'manage', 'POST /api/cameras/wyze/signout': 'manage', 'POST /api/cameras/tuya/list': 'manage', 'GET /api/cameras/find': 'manage', 'POST /api/cameras/onvif': 'manage', 'GET /api/govee': 'manage', 'GET /api/govee/account': 'manage', 'GET /api/brands': 'manage', 'POST /api/brands/link': 'admin', 'POST /api/brands/unlink': 'admin', 'POST /api/brands/sync': 'manage', 'POST /api/brands/alone': 'manage', 'POST /api/lifx/effect': 'control', 'GET /api/lifx/scenes': 'control', 'POST /api/lifx/scene': 'control', 'POST /api/govee/account': 'admin', 'POST /api/govee/account/sync': 'manage', 'POST /api/govee/scenes': 'control', 'POST /api/device/refresh': 'control', 'POST /api/device/trace': 'manage', 'POST /api/climate': 'control', 'POST /api/govee/scene': 'control', 'POST /api/govee/map': 'manage', 'POST /api/govee/blink': 'manage', 'POST /api/cameras/ringfast': 'admin', 'POST /api/cameras/ringfast/off': 'admin', 'POST /api/cameras/remove': 'manage', 'POST /api/cameras/restore': 'manage',
  'POST /api/cameras/settings': 'manage', 'POST /api/cameras/conn': 'manage', 'POST /api/cameras/setconn': 'manage', 'POST /api/cameras/rename': 'manage', 'GET /api/cameras/archive': 'playback', 'POST /api/cameras/archive': 'deleteFootage', 'GET /api/setup/suggest': 'manage', 'POST /api/places/contacts': 'manage', 'POST /api/webcams': 'manage',
  'POST /api/connect': 'admin', 'POST /api/disconnect': 'admin', 'POST /api/ring/signin': 'admin', 'POST /api/ring/verify': 'admin', 'POST /api/ring/signout': 'admin', 'POST /api/ring/pick': 'admin', 'GET /api/ring/accounts': 'admin',
  'POST /api/recording': 'admin', 'GET /api/update': 'admin', 'POST /api/update/check': 'admin', 'POST /api/update/install': 'admin', 'GET /api/cloud': 'admin', 'GET /api/cloud/plans': 'admin', 'POST /api/cloud/auth/start': 'admin', 'POST /api/cloud/auth/finish': 'admin', 'POST /api/cloud/icloud/start': 'admin', 'POST /api/cloud/icloud/code': 'admin', 'POST /api/cloud/icloud/renew': 'admin', 'POST /api/cloud/target': 'admin', 'POST /api/cloud/remove': 'admin', 'POST /api/cloud/test': 'admin', 'POST /api/cloud/folders': 'admin', 'POST /api/cloud/mkdir': 'admin', 'POST /api/cloud/speedtest': 'admin', 'POST /api/settings/internet': 'admin', 'POST /api/setup/complete': 'admin', 'POST /api/location': 'admin',
  'POST /api/newsfeed': 'admin', 'POST /api/client/remove': 'admin', 'GET /api/users': 'admin', 'POST /api/auth/switch-setting': 'admin', 'POST /api/users/save': 'admin', 'POST /api/users/rename': 'admin', 'POST /api/users/2fa-reset': 'admin', 'POST /api/users/remove': 'admin', 'POST /api/guestgroups/save': 'admin', 'POST /api/guestgroups/remove': 'admin', 'POST /api/home': 'admin', 'POST /api/property': 'admin', 'POST /api/house/modelset': 'manage', 'GET /api/netinfo': 'admin', 'POST /api/dnscheck': 'admin', 'GET /api/demo-account': 'admin', 'POST /api/demo-account': 'admin', 'POST /api/alexa/refresh': 'manage', 'POST /api/alexa/remove': 'manage', 'POST /api/groups/save': 'manage', 'POST /api/groups/remove': 'manage', 'POST /api/computers/adopt': 'admin', 'POST /api/routine/hide': 'manage'
};
// What the owner says a device really is, when Amazon's guess is wrong (a wall switch named “Kitchen light”).
const AS_TYPES = { light: ['light', undefined], switch: ['plug', 'switch'], plug: ['plug', 'outlet'], fan: ['plug', 'fan'], appliance: ['plug', 'appliance'] };
const tvSleep = new Map();
const PUBLIC_ROUTES = new Set(['GET /api/health', 'GET /api/setup/status', 'POST /api/setup/account', 'POST /api/auth/login']);

if (store.config.looks && !Array.isArray(store.config.looks)) store.saveConfig({ looks: [] });   // repair: a test build stored per-user looks under this name
const LOOKKEY = /^(roomHero|theme|appBg|mySchemes|startPage|startPin|favSize|favPos|roomSize|roomPos|pageSize|motion|edgeLight|pulses|myPhotos|density|glass|glassOrbs|glassStyle|glassLevel|btnStyle|switchStyle|shapes|sizes|hideWalls|myGrads|walls|holiday|holFx|season|seasonAreas|knob|clockStyle|wxStyle|roomTheme|myColors|roomy|favorites|(?:fav|room)(?:Size|Pos)_(?:mac|ipad|phone))$/;
// Speaker volume: when Spotify is playing on that Echo, set it through Spotify (instant) instead of an Alexa command (seconds).
// Falls back to Alexa when Spotify isn't signed in, isn't playing there, or says no.
const spDevs = {};
async function spotifyVolume(ctx, id, vol) {
  try {
    const user = ctx && ctx.sess && ctx.sess.user; if (!user) return false;
    const sp = alexa.spk ? alexa.spk(id) : null; if (!sp || !sp.name) return false;
    let c = spDevs[user]; if (!c || Date.now() - c.at > 20000) { c = spDevs[user] = { at: Date.now(), list: await spotify.devices(user).catch(() => []) }; }
    const n = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const d = c.list.find((x) => n(x.name) === n(sp.name)); if (!d || !d.active) return false;
    const t0 = Date.now();
    await spotify.send(user, 'PUT', '/me/player/volume?volume_percent=' + Math.max(0, Math.min(100, Math.round(vol))) + '&device_id=' + encodeURIComponent(d.id));
    sp.volume = vol; d.volume = vol; console.log('[control] volume via Spotify', sp.name, vol, (Date.now() - t0) + ' ms'); return true;
  } catch (e) { console.log('[control] Spotify volume failed:', e.message, '— using Alexa'); return false; }
}

const routes = {
  // Two uses, one address: without a sign-in it only says "a Valu Dash hub is here" (Docker's health check, the Windows and Android
  // apps, voice speakers and other homes ask this); signed in, the person's own Health page comes with it.
  'GET /api/health': async (b, ctx) => Object.assign(ctx.sess ? await health.view(ctx.sess.user) : {}, { ok: true, app: 'valu-dash', version: require('../package.json').version, home: store.config.homeName || 'My Home' }),
  'GET /api/setup/status': async (b, ctx) => ({
    needsAccount: !users().length, setupDone: !!store.config.setupDone, authed: !!ctx.sess,
    user: ctx.sess ? ctx.sess.user : null, internet: !!store.config.internet, loginPort: LOGIN_PORT
  }),
  'POST /api/setup/account': async (b, ctx) => {
    if (users().length) throw new Error('An account already exists — sign in instead');
    const u = String(b.username || '').trim(), pw = String(b.password || '');
    if (!/^[\w.@-]{2,40}$/.test(u)) throw new Error('Pick a username (letters, numbers, . _ - @)');
    if (pw.length < 8) throw new Error('Use a password of at least 8 characters');
    store.saveConfig({ users: [Object.assign({ username: u, role: 'owner', name: String(b.name || u).slice(0, 40) }, hashPw(pw))] });
    return Object.assign({ ok: true }, startSession(ctx, u, b.clientName, b.clientId));
  },
  'POST /api/auth/login': async (b, ctx) => {
    throttle(ctx.ip);
    if (demohub.matches(b.username, b.password) && !users().some((x) => x.username.toLowerCase() === String(b.username || '').trim().toLowerCase())) {
      fails.delete(ctx.ip);
      const token = crypto.randomBytes(32).toString('hex');
      store.sessions[sha(token)] = { user: demohub.cfg().username, demo: true, client: 'demo-' + crypto.randomBytes(4).toString('hex'), created: Date.now() };
      store.saveSessions();
      const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      ctx.res.setHeader('Set-Cookie', `vd_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`);
      return { ok: true, demo: true, token: ctx.wantToken ? token : undefined };
    }
    const u = users().find((x) => x.username.toLowerCase() === String(b.username || '').trim().toLowerCase());
    if (!u || !checkPw(u, b.password)) { failed(ctx.ip); throw new Error('Wrong username or password'); }
    if (!isHome(ctx.ip) && !permsOf(u).includes('remote')) throw new Error('This account can only sign in at home');
    const two = check2fa(ctx, u, b); if (two) return two;   // password was right; now the authenticator code
    fails.delete(ctx.ip);
    const out = Object.assign({ ok: true }, startSession(ctx, u.username, b.clientName, b.clientId)); addCookie(ctx.res, ctx.trustCookie); return out;
  },
  // Profile switcher: people in the house swap who is using this screen with one tap. At home no password is asked
  // (unless the house turns that on); away from home, for guests, and for the App Review demo it always is.
  'GET /api/auth/people': async (b, ctx) => {
    const meU = userOf(ctx.sess), guest = !meU || /guest|viewer/.test(roleOf(meU));
    return { askPw: !!store.config.profileSwitchPw || !isHome(ctx.ip) || guest || !!ctx.sess.demo, setting: !!store.config.profileSwitchPw, atHome: isHome(ctx.ip),
      people: ctx.sess.demo ? [] : users().filter((u) => !expired(u) && !/guest/.test(roleOf(u))).map((u) => ({ username: u.username, name: u.name || u.username, role: roleOf(u), me: u.username === ctx.sess.user, avatar: (store.config.avatars || {})[u.username] || null })) };
  },
  'POST /api/auth/switch': async (b, ctx) => {
    if (ctx.sess.demo) throw new Error('Not available in the demo');
    const meU = userOf(ctx.sess), guest = !meU || /guest|viewer/.test(roleOf(meU));
    const u = users().find((x) => x.username === String(b.username || '')); if (!u || expired(u)) throw new Error('That person isn’t here any more');
    if (u.username === ctx.sess.user) return { ok: true, same: true };
    const needPw = !!store.config.profileSwitchPw || !isHome(ctx.ip) || guest;
    if (needPw) { throttle(ctx.ip); if (!b.password) return { ok: false, needPassword: true }; if (!checkPw(u, b.password)) { failed(ctx.ip); throw new Error('Wrong password'); } const two = check2fa(ctx, u, b); if (two) return Object.assign(two, { needPassword: true }); fails.delete(ctx.ip); addCookie(ctx.res, ctx.trustCookie); }
    if (!isHome(ctx.ip) && !permsOf(u).includes('remote')) throw new Error('This account can only be used at home');
    const s0 = store.sessions[ctx.sess.key]; if (!s0) throw new Error('Sign in again');
    // each person keeps their own Home layout on this screen: park the old one, bring back theirs
    const clients = Object.assign({}, store.config.clients || {}), cid = ctx.sess.client, c = clients[cid], up = Object.assign({}, store.config.userPrefs || {});
    let prefs = null;
    if (c) { up[ctx.sess.user] = Object.assign({}, up[ctx.sess.user] || {}); up[ctx.sess.user][cid] = c.prefs || {}; prefs = (up[u.username] || {})[cid] || null; clients[cid] = Object.assign({}, c, { user: u.username, prefs: prefs || c.prefs || {} }); }
    store.saveConfig({ clients, userPrefs: up });
    s0.user = u.username; store.saveSessions();
    return { ok: true, user: u.username, name: u.name || u.username, prefs: prefs };
  },
  'POST /api/auth/switch-setting': async (b) => { store.saveConfig({ profileSwitchPw: !!b.on }); return { on: !!store.config.profileSwitchPw }; },
  'POST /api/auth/logout': async (b, ctx) => {
    delete store.sessions[ctx.sess.key]; store.saveSessions();
    ctx.res.setHeader('Set-Cookie', 'vd_session=; Path=/; Max-Age=0'); return { ok: true };
  },
  'GET /api/auth/2fa': async (b, ctx) => { const u = userOf(ctx.sess) || {}, T = u.totp || {}; return { on: has2fa(u), recoveryLeft: (T.recovery || []).length, devices: (T.trust || []).filter((x) => x.exp > Date.now()).map((x) => ({ name: x.name, until: x.exp })), thisDevice: trusted2fa(ctx, u) }; },
  'POST /api/auth/2fa/setup': async (b, ctx) => {
    if (ctx.sess.demo) throw new Error('Not available in the demo');
    const list = users(), u = list.find((x) => x.username === ctx.sess.user); if (!u) throw new Error('Sign in again');
    throttle(ctx.ip); if (!checkPw(u, b.password)) { failed(ctx.ip); throw new Error('Your password is wrong'); } fails.delete(ctx.ip);
    const secret = TOTP.newSecret(), issuer = (store.config.homeName || 'Valu Dash').replace(/[:]/g, '') + ' (Valu Dash)', link = TOTP.uri(secret, u.username, issuer);
    u.totpPending = { secret, t: Date.now() }; store.saveConfig({ users: list });
    const qr = await require('qrcode').toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri: link, qr, issuer, account: u.username };
  },
  'POST /api/auth/2fa/enable': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === ctx.sess.user); const P = u && u.totpPending;
    if (!P || Date.now() - P.t > 30 * 60e3) throw new Error('Start again — the setup code expired');
    const step = TOTP.verify(P.secret, b.code); if (!step) throw new Error('That code isn’t right — type the 6 digits your authenticator app shows now');
    const codes = TOTP.recovery();
    u.totp = { on: true, secret: P.secret, last: step, recovery: codes.map((c) => sha(c)), since: Date.now(), trust: [] }; delete u.totpPending;
    store.saveConfig({ users: list }); return { ok: true, recovery: codes };
  },
  'POST /api/auth/2fa/recovery': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === ctx.sess.user); if (!has2fa(u)) throw new Error('Two-step sign-in is off');
    if (!checkPw(u, b.password)) { failed(ctx.ip); throw new Error('Your password is wrong'); }
    const codes = TOTP.recovery(); u.totp.recovery = codes.map((c) => sha(c)); store.saveConfig({ users: list }); return { recovery: codes };
  },
  'POST /api/auth/2fa/forget-devices': async (b, ctx) => { const list = users(), u = list.find((x) => x.username === ctx.sess.user); if (u && u.totp) { u.totp.trust = []; store.saveConfig({ users: list }); } return { ok: true }; },
  'POST /api/auth/2fa/disable': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === ctx.sess.user); if (!u) throw new Error('Sign in again');
    throttle(ctx.ip); if (!checkPw(u, b.password)) { failed(ctx.ip); throw new Error('Your password is wrong'); } fails.delete(ctx.ip);
    delete u.totp; delete u.totpPending; store.saveConfig({ users: list }); return { ok: true };
  },
  // the owner can switch it off for someone who lost their phone and their recovery codes
  'POST /api/users/2fa-reset': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === String(b.username || '')); if (!u) throw new Error('No such person');
    if (roleOf(u) === 'owner' && roleOf(userOf(ctx.sess)) !== 'owner') throw new Error('Only the owner can do that');
    delete u.totp; delete u.totpPending; store.saveConfig({ users: list }); return { ok: true };
  },
  'POST /api/auth/password': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === ctx.sess.user);
    if (!checkPw(u, b.current)) throw new Error('Current password is wrong');
    if (String(b.next || '').length < 8) throw new Error('Use at least 8 characters');
    Object.assign(u, hashPw(String(b.next))); store.saveConfig({ users: list }); return { ok: true };
  },
  'POST /api/groups/save': async (b) => {
    const g = b.group || {}, ids = (Array.isArray(g.ids) ? g.ids : []).map(String).filter((x) => !/^grp:/.test(x)).slice(0, 60);
    if (ids.length < 2) throw new Error('Pick at least two devices');
    const clean = { id: /^[a-z0-9]{3,30}$/i.test(g.id || '') ? g.id : 'g' + crypto.randomBytes(4).toString('hex'), name: String(g.name || 'Group').trim().slice(0, 40) || 'Group', ids,
      set: g.set && typeof g.set === 'object' ? g.set : {}, room: g.room ? String(g.room).slice(0, 40) : '', hideMembers: g.hideMembers !== false, twin: g.twin && !ids.includes(String(g.twin)) ? String(g.twin).slice(0, 120) : '' };
    store.saveConfig({ devGroups: devGroupsCfg().filter((x) => x.id !== clean.id).concat([clean]) }); push(); return { group: clean, groups: devGroupsCfg() };
  },
  'POST /api/groups/remove': async (b) => { store.saveConfig({ devGroups: devGroupsCfg().filter((x) => x.id !== String(b.id || '')) }); push(); return { groups: devGroupsCfg() }; },
  'POST /api/alexa/remove': async (b) => { const r = await alexa.removeAppliance(String(b.id || '')); push(); return r; },
  'POST /api/routine/hide': async (b) => { const id = String(b.id || ''), cur = store.config.hiddenRoutines || []; store.saveConfig({ hiddenRoutines: b.hidden === false ? cur.filter((x) => x !== id) : cur.filter((x) => x !== id).concat([id]) }); push(); return { hidden: store.config.hiddenRoutines }; },
  'POST /api/alexa/refresh': async () => { await alexa.refresh(); push(); return { ok: true, devices: alexa.devices().length }; },
  'GET /api/demo-account': async () => demohub.info(),
  'POST /api/demo-account': async (b) => demohub.set(b),
  'GET /api/me': async (b, ctx) => {
    const clients = store.config.clients || {}, me = clients[ctx.sess.client] || { name: 'Screen', prefs: {} };
    return {
      user: ctx.sess.user, clientId: ctx.sess.client, client: { name: me.name, prefs: me.prefs || {} }, look: ((store.config.userLooks || {})[ctx.sess.user]) || null,
      clients: Object.keys(clients).map((id) => ({ id, name: clients[id].name, user: clients[id].user || '', lastSeen: clients[id].lastSeen || clients[id].created, me: id === ctx.sess.client, screen: clients[id].screen || null, size: clients[id].size || null, online: onlineClients().has(id), sessions: Object.values(store.sessions).filter((x) => x.client === id).length })),
      internet: !!store.config.internet, externalUrl: store.config.externalUrl || '', setupDone: !!store.config.setupDone, loginPort: LOGIN_PORT,
      // your other screens' Home layouts, so the native apps can show the same Home you arranged on the web
      screens: Object.keys(clients).filter((id) => clients[id].user === ctx.sess.user && id !== ctx.sess.client).map((id) => { const p = clients[id].prefs || {}, dash = {}; ['dashOrder', 'dashHidden', 'dashSize', 'dashGrid', 'dashGridOn', 'dashCustom', 'dashDevOrder'].forEach((k) => { if (p[k] != null) dash[k] = p[k]; }); return { id, name: clients[id].name, lastSeen: clients[id].lastSeen || clients[id].created || 0, dash }; }).filter((x) => x.dash.dashOrder || x.dash.dashGrid).sort((a, b) => b.lastSeen - a.lastSeen),
      role: roleOf(userOf(ctx.sess)), perms: permsOf(userOf(ctx.sess)), name: (userOf(ctx.sess) || {}).name || ctx.sess.user, avatar: (store.config.avatars || {})[ctx.sess.user] || null, homeLayouts: (store.config.homeLayouts || {})[ctx.sess.user] || {}, home: { name: store.config.homeName || 'My Home', location: loc() }, atHome: isHome(ctx.ip)
    };
  },
  // The native apps' Home layout belongs to the person, not the screen: one for Macs and iPads ("wide"), one for iPhones ("phone").
  // Kept apart from the web app's per-screen layout, so arranging Home in the app never changes the web app's Home.
  'POST /api/me/home': async (b, ctx) => {
    const kind = b.kind === 'phone' ? 'phone' : 'wide', u = ctx.sess.user;
    if (!u) throw new Error('Sign in first');
    if (!b.prefs || typeof b.prefs !== 'object' || Array.isArray(b.prefs)) throw new Error('No layout');
    if (JSON.stringify(b.prefs).length > 200000) throw new Error('That layout is too large');
    const all = Object.assign({}, store.config.homeLayouts || {}), mine = Object.assign({}, all[u] || {});
    mine[kind] = Object.assign({}, b.prefs, { at: Date.now(), from: ctx.sess.client || '' });
    all[u] = mine; store.saveConfig({ homeLayouts: all });
    pushUser(u, 'home', { kind, from: ctx.sess.client || '' });
    return { ok: true };
  },
  'POST /api/me/avatar': async (b, ctx) => {
    const all = Object.assign({}, store.config.avatars || {}), u = ctx.sess.user;
    if (b.clear) { delete all[u]; store.saveConfig({ avatars: all }); return { avatar: null }; }
    const cur = all[u] || {}, a = { kind: ['photo', 'emoji', 'initial', 'person'].includes(b.kind) ? b.kind : cur.kind || 'person', glass: b.glass != null ? !!b.glass : cur.glass !== false };
    a.photo = b.photo !== undefined ? b.photo : cur.photo || null;
    if (a.photo && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(a.photo)) throw new Error('That is not a picture');
    if (a.photo && a.photo.length > 1.5e6) throw new Error('Picture is too large');
    a.cut = b.cut != null ? !!b.cut : !!cur.cut;
    a.emoji = String(b.emoji != null ? b.emoji : cur.emoji || '').slice(0, 16);
    a.badge = String(b.badge != null ? b.badge : cur.badge || '').slice(0, 16);
    a.color = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : cur.color || '';
    a.style = ['orb', 'pop'].includes(b.style) ? b.style : cur.style || 'orb';
    a.flagBg = b.flagBg != null ? !!b.flagBg : !!cur.flagBg;
    all[u] = a; store.saveConfig({ avatars: all }); return { avatar: a };
  },
  // Another screen's layout (the fridge, a wall tablet), opened from any app or browser by its user or anyone who manages the home.
  'POST /api/client/prefs': async (b, ctx) => {
    const id = String(b.id || ''), c = (store.config.clients || {})[id];
    if (!c) throw new Error('That screen is gone');
    if (id !== ctx.sess.client && !can(ctx.sess, 'manage') && c.user !== ctx.sess.user) throw new Error('Only its user or a home manager can change that screen');
    return { id, name: c.name, prefs: c.prefs || {} };
  },
  'POST /api/client': async (b, ctx) => {
    const clients = store.config.clients || {}, other = b.id && String(b.id) !== ctx.sess.client;
    const me = clients[other ? String(b.id) : ctx.sess.client];
    if (!me) throw new Error('Unknown screen');
    if (other && !can(ctx.sess, 'manage') && me.user !== ctx.sess.user) throw new Error('Only its user or a home manager can change that screen');
    if (b.size !== undefined) me.size = b.size ? String(b.size).slice(0, 40) : null;   // the size you edit this screen at (iPad 13", 1920×1080 …)
    if (other) {   // replace (not merge) so removed items stay removed, and tell that screen right away
      if (b.name) me.name = String(b.name).slice(0, 40);
      if (b.prefs && typeof b.prefs === 'object') me.prefs = b.prefs;
      store.saveConfig({ clients }); pushPrefs(String(b.id), me.prefs || {}); return { ok: true };
    }
    if (b.name) me.name = String(b.name).slice(0, 40);
    if (b.screen && typeof b.screen === 'object') me.screen = { w: +b.screen.w || 0, h: +b.screen.h || 0, dpr: +b.screen.dpr || 1, kind: String(b.screen.kind || '').slice(0, 30) };
    // Your look (theme, background, glass, buttons…) belongs to you, not the device — every screen you sign in on wears it.
    // Only what this screen really changed becomes your look: the web app posts ALL its prefs on every save, and a page
    // still holding an older look (another screen, a page left open) must never put that old look back.
    // The web app (0.7.72+) and the native apps say which look keys they changed (b.look: [...]); only those become your look.
    // A save that doesn't say (a page still running older code) changes this screen's prefs only, never your look.
    const changed = {};
    if (b.prefs && typeof b.prefs === 'object') {
      const named = Array.isArray(b.look) ? b.look.map(String) : [];
      Object.keys(b.prefs).forEach((k) => { if (LOOKKEY.test(k) && named.includes(k)) changed[k] = b.prefs[k]; });
      me.prefs = Object.assign({}, me.prefs, b.prefs);
    }
    let userLooks = store.config.userLooks || {};
    if (ctx.sess.user && Object.keys(changed).length) userLooks = Object.assign({}, userLooks, { [ctx.sess.user]: Object.assign({}, userLooks[ctx.sess.user], changed) });
    me.lastSeen = Date.now(); store.saveConfig({ clients, userLooks });
    if (ctx.sess.user && Object.keys(changed).length) pushUser(ctx.sess.user, 'look', { keys: Object.keys(changed), from: ctx.sess.client });   // your look changed: every screen you're on re-reads it
    return { ok: true };
  },
  // Sign a screen out (its layout is kept, so it looks the same when someone signs in on it again).
  'POST /api/client/signout': async (b, ctx) => {
    const id = String(b.id || ''), c = (store.config.clients || {})[id];
    if (!c) throw new Error('That screen is gone');
    if (id === ctx.sess.client) throw new Error('This is the screen you are using — use Sign out instead');
    if (!can(ctx.sess, 'admin') && c.user !== ctx.sess.user) throw new Error('Only its user or an admin can sign that screen out');
    let n = 0; Object.keys(store.sessions).forEach((k) => { if (store.sessions[k].client === id) { delete store.sessions[k]; n++; } }); store.saveSessions();
    for (const res of clients) if (res.vdClient === id) { try { res.end(); } catch (e) { /* ignore */ } }
    return { ok: true, signedOut: n };
  },
  'POST /api/client/remove': async (b, ctx) => {
    const id = String(b.id || ''), clients = store.config.clients || {};
    if (id === ctx.sess.client) throw new Error('This is the screen you are using');
    delete clients[id];
    Object.keys(store.sessions).forEach((k) => { if (store.sessions[k].client === id) delete store.sessions[k]; });
    store.saveConfig({ clients }); store.saveSessions(); return { ok: true };
  },
  'GET /api/users': async (b, ctx) => ({
    roles: Object.keys(ROLES).map((r) => ({ id: r, perms: ROLES[r] })), perms: PERMS,
    users: users().map((u) => ({ username: u.username, name: u.name || u.username, twoStep: has2fa(u), role: roleOf(u), perms: permsOf(u), custom: Array.isArray(u.perms), me: u.username === ctx.sess.user, allowDevices: u.allowDevices || null, allowRoutines: u.allowRoutines || null, expires: u.expires || null, group: u.group || null })),
    groups: store.config.guestGroups || []
  }),
  'POST /api/guestgroups/save': async (b) => {
    const list = (store.config.guestGroups || []).slice(), id = b.id || ('gg' + Date.now().toString(36));
    const g = { id, name: String(b.name || 'Guests').slice(0, 40), devices: (Array.isArray(b.devices) ? b.devices : []).map(String).slice(0, 500), routines: (Array.isArray(b.routines) ? b.routines : []).map(String).slice(0, 300) };
    const i = list.findIndex((x) => x.id === id); if (i >= 0) list[i] = g; else list.push(g);
    store.saveConfig({ guestGroups: list }); push(); return { group: g };
  },
  'POST /api/guestgroups/remove': async (b) => { store.saveConfig({ guestGroups: (store.config.guestGroups || []).filter((x) => x.id !== String(b.id)) }); users().forEach((u) => { if (u.group === String(b.id)) delete u.group; }); store.saveConfig({ users: users() }); push(); return { ok: true }; },
  'POST /api/users/save': async (b, ctx) => {
    const list = users(), name = String(b.username || '').trim();
    let u = list.find((x) => x.username.toLowerCase() === name.toLowerCase());
    const meRole = roleOf(userOf(ctx.sess));
    const role = ROLES[b.role] ? b.role : 'member';
    if (role === 'owner' && meRole !== 'owner') throw new Error('Only the owner can make another owner');
    if (u && roleOf(u) === 'owner' && meRole !== 'owner') throw new Error('Only the owner can change the owner');
    if (!u) {
      if (!/^[\w.@-]{2,40}$/.test(name)) throw new Error('Pick a username (letters, numbers, . _ - @)');
      if (String(b.password || '').length < 8) throw new Error('Give them a password of at least 8 characters');
      u = { username: name }; list.push(u);
    } else if (b.password) {
      if (String(b.password).length < 8) throw new Error('Use at least 8 characters'); 
    }
    if (u.username === ctx.sess.user && role !== roleOf(u) && meRole === 'owner' && !list.some((x) => x !== u && roleOf(x) === 'owner')) throw new Error('Keep at least one owner');
    if (b.password) Object.assign(u, hashPw(String(b.password)));
    u.name = String(b.name || u.name || u.username).slice(0, 40); u.role = role; delete u.admin;
    if (Array.isArray(b.perms)) { const p = b.perms.filter((x) => PERMS[x]); u.perms = JSON.stringify(p.slice().sort()) === JSON.stringify(ROLES[role].slice().sort()) ? undefined : p; }
    else u.perms = undefined;
    if (role === 'owner') u.perms = undefined;   // the owner can always do everything
    u.allowDevices = Array.isArray(b.allowDevices) && role !== 'owner' ? b.allowDevices.map(String).slice(0, 500) : undefined;
    u.allowRoutines = Array.isArray(b.allowRoutines) && role !== 'owner' ? b.allowRoutines.map(String).slice(0, 300) : undefined;
    u.expires = b.expires && role !== 'owner' ? (Date.parse(b.expires + 'T23:59:59') || undefined) : undefined;
    u.group = b.group && role !== 'owner' && (store.config.guestGroups || []).some((g) => g.id === b.group) ? String(b.group) : undefined;
    store.saveConfig({ users: list });
    // a changed password or reduced rights signs that person out everywhere except this screen
    if (b.password || b.perms || b.allowDevices) Object.keys(store.sessions).forEach((k) => { if (store.sessions[k].user === u.username && k !== ctx.sess.key) delete store.sessions[k]; });
    store.saveSessions(); return { ok: true };
  },
  // 0.7.231: change someone's username (also the owner's / admin's). Everything kept under the old name moves with it.
  'POST /api/users/rename': async (b, ctx) => {
    const list = users(), from = String(b.username || '').trim(), to = String(b.newUsername || '').trim();
    const u = list.find((x) => x.username.toLowerCase() === from.toLowerCase()); if (!u) throw new Error('No such person');
    if (roleOf(u) === 'owner' && roleOf(userOf(ctx.sess)) !== 'owner') throw new Error('Only the owner can change the owner');
    if (!/^[\w.@-]{2,40}$/.test(to)) throw new Error('Pick a username (letters, numbers, . _ - @)');
    if (to === u.username) return { ok: true, username: to };
    if (list.some((x) => x !== u && x.username.toLowerCase() === to.toLowerCase())) throw new Error('Someone already has that username');
    const old = u.username; u.username = to;
    const patch = { users: list };
    Object.entries(store.config).forEach(([k, v]) => {   // userPrefs, userLooks, avatars, homeLayouts, musicFavs, musicState… keyed by username
      if (k === 'users' || !v || typeof v !== 'object' || Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, old)) return;
      const n = Object.assign({}, v); n[to] = n[old]; delete n[old]; patch[k] = n;
    });
    if (store.config.clients) { const c = {}; Object.entries(store.config.clients).forEach(([id, x]) => { c[id] = x && x.user === old ? Object.assign({}, x, { user: to }) : x; }); patch.clients = c; }
    store.saveConfig(patch);
    Object.values(store.sessions).forEach((x) => { if (x.user === old) x.user = to; }); store.saveSessions();
    console.log('[users] renamed', old, '→', to); return { ok: true, username: to };
  },
  'POST /api/users/remove': async (b, ctx) => {
    const list = users(), u = list.find((x) => x.username === String(b.username || ''));
    if (!u) throw new Error('No such user');
    if (u.username === ctx.sess.user) throw new Error('You can’t remove yourself');
    if (roleOf(u) === 'owner' && roleOf(userOf(ctx.sess)) !== 'owner') throw new Error('Only the owner can remove an owner');
    store.saveConfig({ users: list.filter((x) => x !== u) });
    Object.keys(store.sessions).forEach((k) => { if (store.sessions[k].user === u.username) delete store.sessions[k]; });
    store.saveSessions(); return { ok: true };
  },
  // The house itself: its real outline (footprint) and storeys from OpenStreetMap's public building data.
  // Zillow has no public access, so the user can type the square footage / storeys from it instead.
  // Sub-domain helper: this home's public IP, and whether a name already points here and answers over https.
  'GET /api/netinfo': async () => {
    let ip = ''; for (const u of ['https://api.ipify.org', 'https://ifconfig.me/ip', 'https://icanhazip.com']) { try { const r = await fetch(u, { signal: AbortSignal.timeout(6000) }); if (r.ok) { ip = (await r.text()).trim(); if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) break; } } catch (e) { /* next */ } }
    return { publicIp: ip, port: PORT, lan: IP };
  },
  'POST /api/dnscheck': async (b) => {
    const host = String(b.host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw new Error('Type a name like home.yourdomain.com');
    const dns = require('dns').promises, out = { host, ips: [], cname: '', https: false, valu: false };
    try { out.ips = await dns.resolve4(host); } catch (e) { /* not yet */ }
    try { out.cname = (await dns.resolveCname(host))[0] || ''; } catch (e) { /* none */ }
    try { const r = await fetch('https://' + host + '/api/health', { signal: AbortSignal.timeout(8000) }); out.https = true; const j = await r.json().catch(() => ({})); out.valu = j.app === 'valu-dash'; } catch (e) { out.httpsError = String(e.cause && e.cause.code || e.message); }
    return out;
  },
  'POST /api/house/modelset': async (b) => { const m = store.config.houseModel; if (!m) throw new Error('No 3D scan yet'); if (b.turn != null) m.turn = (+b.turn || 0) % 360; if (b.scale != null) m.scale = Math.max(0.2, Math.min(5, +b.scale || 1)); if (b.hideWalls != null) m.hideWalls = !!b.hideWalls; store.saveConfig({ houseModel: m }); push(); return m; },
  'GET /api/property': async () => ({ property: store.config.property || null, address: (store.config.location || {}).address || '' }),
  'POST /api/property': async (b) => {
    const cur = store.config.property || {};
    if (b.refresh) {
      const l = loc();
      const q = `[out:json][timeout:20];way(around:60,${l.lat},${l.lon})[building];out geom tags;`;
      const r = await overpass(q);
      if (!r.ok) throw new Error('The public map service is busy — try again in a minute');
      const ways = ((await r.json()).elements || []).filter((w) => w.geometry && w.geometry.length > 3);
      if (!ways.length) throw new Error('No building outline is on the public map at your address yet. You can still set storeys and size by hand.');
      const kx = 111320 * Math.cos(l.lat * Math.PI / 180), ky = 110540;
      const toM = (g) => g.map((p) => [(p.lon - l.lon) * kx, -(p.lat - l.lat) * ky]);
      const inside = (pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > 0) !== (yj > 0) && 0 < (xj - xi) * (0 - yi) / (yj - yi) + xi) c = !c; } return c; };
      const area = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length]; a += x1 * y2 - x2 * y1; } return Math.abs(a / 2); };
      const dist = (pts) => Math.min(...pts.map(([x, y]) => Math.hypot(x, y)));
      const cands = ways.map((w) => { let pts = toM(w.geometry); pts.pop(); return { w, pts, a: area(pts), in: inside(pts), d: dist(pts) }; })
        .filter((c) => c.a > 25 && !/^(shed|garage|carport|roof|greenhouse)$/.test(c.w.tags.building));
      cands.sort((a, b2) => (b2.in - a.in) || (a.d - b2.d));
      const c = cands[0]; if (!c) throw new Error('Only sheds or garages are on the map at your address.');
      const cx = c.pts.reduce((s2, p) => s2 + p[0], 0) / c.pts.length, cy = c.pts.reduce((s2, p) => s2 + p[1], 0) / c.pts.length;
      const t = c.w.tags || {};
      cur.lat = +(l.lat - cy / ky).toFixed(7); cur.lon = +(l.lon + cx / kx).toFixed(7);
      Object.assign(cur, { footprint: c.pts.map(([x, y]) => [+(x - cx).toFixed(2), +(y - cy).toFixed(2)]), footSqft: Math.round(c.a * 10.764), osmId: c.w.id, fetched: Date.now(),
        levels: cur.levelsSet ? cur.levels : (+t['building:levels'] || cur.levels || 2), roof: cur.roofSet ? cur.roof : (/flat/.test(t['roof:shape'] || '') ? 'flat' : cur.roof || 'hip') });
    }
    if (b.refresh && !b.zillow && !cur.sqft) b.zillow = cur.zillow || ('https://www.zillow.com/homes/' + encodeURIComponent(String((store.config.location || {}).address || '').replace(/,?\s*(USA|United States)$/i, '')).replace(/%20/g, '-') + '_rb/'), b.zillowQuiet = true;
    if (b.zillow) {
      const zu = String(b.zillow).trim();
      if (!/^https:\/\/(www\.)?zillow\.com\/(homedetails|homes)\//i.test(zu)) throw new Error('Paste the Zillow page link for your house (it starts with https://www.zillow.com/homedetails/)');
      let html = '';
      try { const r = await fetch(zu, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', Accept: 'text/html', 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) }); html = await r.text(); } catch (e) { /* blocked */ }
      const num = (re) => { const m = re.exec(html); return m ? +String(m[1]).replace(/,/g, '') : null; };
      const beds = num(/\\?"bedrooms\\?":\s*(\d+)/), baths = num(/\\?"bathrooms\\?":\s*([\d.]+)/), sqft = num(/\\?"livingArea\\?":\s*([\d.]+)/), year = num(/\\?"yearBuilt\\?":\s*(\d{4})/), stories = num(/\\?"stories\\?":\s*(\d+)/);
      if (!b.zillowQuiet) cur.zillow = zu;
      if (!beds && !sqft && b.zillowQuiet) { /* Zillow said no — the boxes can be filled by hand */ }
      else if (!beds && !sqft) { store.saveConfig({ property: cur }); throw new Error('Zillow blocked the lookup from your server — type the numbers from the page into the boxes instead'); }
      if (beds) cur.beds = beds; if (baths) cur.baths = baths; if (sqft) cur.sqft = Math.round(sqft); if (year) cur.year = year;
      if (stories) { cur.levels = Math.max(1, Math.min(5, stories)); cur.levelsSet = true; }
      else if (sqft && cur.footSqft && !cur.levelsSet) cur.levels = Math.max(1, Math.min(4, Math.round(sqft / cur.footSqft)));
    }
    if (b.levels != null) { cur.levels = Math.max(1, Math.min(5, Math.round(+b.levels) || 1)); cur.levelsSet = true; }
    if (b.roof) { cur.roof = ['hip', 'gable', 'flat'].includes(b.roof) ? b.roof : 'hip'; cur.roofSet = true; }
    if (b.sqft != null) cur.sqft = Math.max(0, Math.min(50000, Math.round(+b.sqft) || 0));
    if (b.beds != null) cur.beds = Math.max(0, Math.min(20, Math.round(+b.beds) || 0));
    if (b.baths != null) cur.baths = Math.max(0, Math.min(20, +b.baths || 0));
    if (b.turn != null) cur.turn = ((Math.round(+b.turn) || 0) % 360 + 360) % 360;
    if (b.wall) cur.wall = /^#[0-9a-f]{6}$/i.test(b.wall) ? b.wall : cur.wall;
    if (b.roofColor) cur.roofColor = /^#[0-9a-f]{6}$/i.test(b.roofColor) ? b.roofColor : cur.roofColor;
    if (b.clear) { store.saveConfig({ property: null }); push(); return { property: null }; }
    store.saveConfig({ property: cur }); push(); return { property: cur };
  },
  // The home: its name and street address (used for weather, Nearby and the map)
  'POST /api/home': async (b) => {
    const patch = {};
    if (b.name) patch.homeName = String(b.name).trim().slice(0, 40);
    if (b.address && b.lat != null && b.lon != null && isFinite(+b.lat) && isFinite(+b.lon)) {
      const q = String(b.address).trim().slice(0, 200), parts = q.split(',').map((x) => x.trim());
      patch.location = { name: (parts.length > 2 ? parts[parts.length - 3] + ', ' + parts[parts.length - 2] : q), address: q, lat: +b.lat, lon: +b.lon };
      delete cache.places;
    } else if (b.address) {
      const q = String(b.address).trim().slice(0, 200);
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&countrycodes=us&q=' + encodeURIComponent(q), { headers: { 'User-Agent': 'ValuDash/0.1 (self-hosted home hub)' } });
      const j = r.ok ? await r.json() : [];
      if (!j[0]) throw new Error('Could not find that address — try street, town and state');
      const a = j[0].address || {};
      patch.location = { name: (a.city || a.town || a.village || a.hamlet || a.county || q) + (a.state ? ', ' + a.state : ''), address: q, lat: +j[0].lat, lon: +j[0].lon };
      delete cache.places;
    }
    store.saveConfig(patch); push(); return { ok: true, name: store.config.homeName || 'My Home', location: loc() };
  },
  // Nearby: restaurants and a yellow-pages directory from OpenStreetMap, plus your own numbers
  'POST /api/places': async (b) => {
    const cat = PLACE_CATS[b.cat] ? b.cat : 'food';
    const l = loc(), radius = Math.min(40000, Math.max(1000, +b.radius || 12000));
    let list = [], error = '';
    try { list = await cached('pl:' + cat + ':' + l.lat + ':' + l.lon + ':' + radius, 24 * 3600e3, async () => {
      const q = `[out:json][timeout:20];(${PLACE_CATS[cat].q.map((t) => `nwr[${t}](around:${radius},${l.lat},${l.lon});`).join('')});out center tags 120;`;
      const r = await overpass(q);
      if (!r.ok) throw new Error('The map directory is busy — try again in a minute');
      const j = await r.json();
      return (j.elements || []).filter((e) => e.tags && e.tags.name).map((e) => {
        const t = e.tags, la = e.lat || (e.center && e.center.lat), lo = e.lon || (e.center && e.center.lon);
        return {
          name: t.name, kind: (t.cuisine || t.amenity || t.shop || t.healthcare || t.craft || t.office || t.tourism || t.leisure || '').replace(/_/g, ' ').replace(/;/g, ', '),
          phone: t.phone || t['contact:phone'] || '', web: t.website || t['contact:website'] || '', hours: t.opening_hours || '',
          addr: [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') + (t['addr:city'] ? ', ' + t['addr:city'] : ''),
          miles: Math.round(dist(l.lat, l.lon, la, lo) * 10) / 10, lat: la, lon: lo,
          delivery: t.delivery === 'yes', takeaway: t.takeaway === 'yes'
        };
      }).sort((a, b2) => a.miles - b2.miles).slice(0, 80);
    }); } catch (e) { error = 'The map directory didn’t answer — try again in a minute'; }
    return { error, cat, cats: Object.keys(PLACE_CATS).map((k) => ({ id: k, name: PLACE_CATS[k].name })), places: list, contacts: store.config.contacts || [] };
  },
  'POST /api/places/contacts': async (b) => {
    const list = (Array.isArray(b.contacts) ? b.contacts : []).slice(0, 200).map((c) => ({ name: String(c.name || '').slice(0, 60), kind: String(c.kind || '').slice(0, 40), phone: String(c.phone || '').slice(0, 30), web: /^https?:\/\//.test(c.web || '') ? String(c.web).slice(0, 300) : '', note: String(c.note || '').slice(0, 200) })).filter((c) => c.name);
    store.saveConfig({ contacts: list }); return { ok: true };
  },
  // Community webcams: public snapshot images or web pages (traffic, beach, town square…)
  'POST /api/webcams': async (b) => {
    const list = (Array.isArray(b.webcams) ? b.webcams : []).slice(0, 40).map((w) => ({ name: String(w.name || '').slice(0, 60), url: String(w.url || '').trim().slice(0, 500), kind: w.kind === 'page' ? 'page' : 'image' })).filter((w) => w.name && /^https:\/\//.test(w.url));
    store.saveConfig({ webcams: list }); push(); return { ok: true };
  },
  // Diagnostics: what Alexa sent for rooms/devices (owner only). Helps match new Amazon formats.
  'GET /api/debug/alexa': async () => {
    const raw = await alexa.call('getSmarthomeGroups').catch((e) => ({ error: e.message }));
    const trim = (o, d) => (d > 5 || o == null ? o : Array.isArray(o) ? o.slice(0, 40).map((x) => trim(x, d + 1)) : typeof o === 'object' ? Object.fromEntries(Object.entries(o).slice(0, 40).map(([k, v]) => [k, trim(v, d + 1)])) : o);
    const shRaw = await alexa.call('getSmarthomeDevices').catch((e) => ({ error: e.message }));
    let sample = null; (function find(o, d) { if (sample || d > 8 || !o || typeof o !== 'object') return; if (o.applianceId && o.friendlyName) { sample = o; return; } Object.values(o).forEach((v) => find(v, d + 1)); })(shRaw, 0);
    return { counts: { appliances: (alexa.appliances || []).length, speakers: (alexa.speakers || []).length, statesKnown: Object.keys(alexa.states || {}).length, lastPollAnswered: alexa.pollGot == null ? 'not finished yet' : alexa.pollGot, pollRunning: !!alexa.polling, pollStage: alexa.pollStage || '', pollStartedSecondsAgo: alexa.pollStarted ? Math.round((Date.now() - alexa.pollStarted) / 1000) : null, lastPollSecondsAgo: alexa.pollDone ? Math.round((Date.now() - alexa.pollDone) / 1000) : null, pollMode: alexa.pollMode || 'raw', pollErrors: (alexa.pollErrors || []).slice(0, 6) }, statesSample: Object.entries(alexa.states || {}).slice(0, 8), applianceSample: trim(sample, 0),
      groupsParsed: await alexa.groups().catch((e) => e.message), groupsRaw: trim(raw, 0), devices: alexa.devices().map((d) => ({ id: d.id, name: d.name, type: d.type, temp: d.temp })), appliances: (alexa.appliances || []).slice(0, 120) };
  },
  'GET /api/lists': async () => ({ lists: await alexa.lists(), defaultList: store.config.defaultList || '' }),
  'POST /api/lists/default': async (b) => { store.saveConfig({ defaultList: String(b.list || '').slice(0, 200) }); push(); return { ok: true }; },
  'GET /api/reminders': async () => ({ reminders: await alexa.reminders(), speakers: alexa.speakers.filter((x) => x.type === 'echo').map((x) => ({ id: x.serial, name: x.name, online: x.online })) }),
  'POST /api/reminders/add': async (b) => {
    await alexa.addReminder(b);
    if (b.phone && +b.t > Date.now()) store.saveConfig({ phoneQueue: (store.config.phoneQueue || []).concat([{ at: +b.t, text: String(b.text || '').slice(0, 150), title: 'Reminder' }]).slice(-200) });
    return { reminders: await alexa.reminders() };
  },
  'POST /api/reminders/remove': async (b) => { await alexa.deleteReminder(String(b.id)); return { reminders: await alexa.reminders() }; },
  'POST /api/lists/items': async (b) => listOut(b.list),
  'POST /api/lists/add': async (b) => { await alexa.addListItem(b.list, b.text); setTimeout(() => listSync.syncAll().catch(() => {}), 1500); return listOut(b.list); },
  'POST /api/lists/set': async (b) => { await alexa.setListItem(b.list, String(b.id), b); setTimeout(() => listSync.syncAll().catch(() => {}), 1500); return listOut(b.list); },
  'POST /api/lists/remove': async (b) => { await alexa.deleteListItem(b.list, String(b.id)); setTimeout(() => listSync.syncAll().catch(() => {}), 1500); return listOut(b.list); },
  'POST /api/lists/suggest-hide': async (b) => { listHist.hide(String(b.list || ''), ListHistory.norm(b.key), 4); return { ok: true }; },
  // Address search for setup (suggestions as you type)
  'POST /api/geo/suggest': async (b) => {
    const q = String(b.q || '').trim().slice(0, 120);
    if (q.length < 4) return { results: [] };
    return cached('geo:' + q.toLowerCase(), 3600e3, async () => {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&addressdetails=1&countrycodes=us&q=' + encodeURIComponent(q), { headers: { 'User-Agent': 'ValuDash/0.1 (self-hosted home hub)' } });
      const j = r.ok ? await r.json() : [];
      return { results: j.map((x) => {
        const a = x.address || {}, street = [a.house_number, a.road].filter(Boolean).join(' ');
        const town = a.city || a.town || a.village || a.hamlet || a.county || '';
        return { label: [street || x.name, town, a.state, a.postcode].filter(Boolean).join(', '), lat: +x.lat, lon: +x.lon };
      }).filter((x) => x.label) };
    });
  },
  'GET /api/homekit': async () => homekit.info(),
  'POST /api/homekit': async (b) => { await homekit.setEnabled(!!b.enabled); return homekit.info(); },
  'POST /api/homekit/camera': async (b) => { await homekit.setCamera(String(b.id), !!b.on); await new Promise((r) => setTimeout(r, 600)); return homekit.info(); },
  'POST /api/homekit/reset': async (b) => { await homekit.reset(String(b.id)); await new Promise((r) => setTimeout(r, 600)); return homekit.info(); },
  'GET /api/ai': async () => ai.info(),
  'POST /api/ai': async (b) => { await ai.setEnabled(!!b.enabled); return ai.info(); },
  'POST /api/search': async (b) => ai.search(b || {}),
  'POST /api/ai/ignore': async (b) => ai.ignore(String(b.cam), Array.isArray(b.box) ? b.box.slice(0, 4) : [0, 0, 0, 0], b.group ? String(b.group) : null),
  'POST /api/ai/ignore-clear': async (b) => ai.ignoreClear(String(b.cam)),
  'GET /api/clip': async () => clip.info(),
  'POST /api/clip/install': async () => clip.install(),
  'POST /api/clip/reindex': async (b) => { clip.backfill(Math.max(1, Math.min(90, +b.days || 30))); return clip.info(); },
  'POST /api/smartsearch': async (b) => clip.search(b || {}),
  'POST /api/recordings/paths': async (b) => ai.paths(b || {}),
  'POST /api/report': async (b) => ai.report(b || {}),
  'POST /api/recordings/calendar': async (b) => {
    const m = /^\d{4}-\d{2}$/.test(b.month) ? b.month : CameraService.ymdOf(Date.now()).slice(0, 7);
    return { month: m, days: cams.recDir() ? cams.calendar(m) : {}, events: ai.monthCounts(m) };
  },
  'POST /api/recordings/day': async (b) => {
    if (b.day === 'last24') {   // a rolling 24 hours ending now (yesterday + today, trimmed)
      const end = Date.now(), start = end - 864e5, days = [CameraService.ymdOf(start), CameraService.ymdOf(end)].filter((d, i, a) => a.indexOf(d) === i);
      const list = cams.all().map((c) => { let items = []; days.forEach((d) => { try { items = items.concat(cams.recordings(c.id, d)); } catch (e) { /* no drive */ } }); return { id: c.id, name: c.name, items: items.filter((r) => (r.end || r.start) > start).sort((x, y) => x.start - y.start) }; });
      let events = []; days.forEach((d) => { const ds = clip.descriptions(d); events = events.concat((ai.dayEvents(d) || []).map((e) => (ds[e.id] ? Object.assign(e, { desc: ds[e.id] }) : e))); });
      list.forEach((c) => { c.log = cams.recLogRange(start - 3600e3, end, c.id); });   // 0.7.201: why footage is missing
      return { day: 'last24', start, end, cams: list, events: events.filter((e) => e.t >= start) };
    }
    const day = /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : CameraService.ymdOf(Date.now());
    const list = cams.all().map((c) => { let items = []; try { items = cams.recordings(c.id, day); } catch (e) { /* no drive */ } return { id: c.id, name: c.name, items }; });
    { const d0 = new Date(day + 'T00:00:00').getTime(); list.forEach((c) => { c.log = cams.recLogRange(d0 - 3600e3, d0 + 864e5, c.id); }); }
    const ds = clip.descriptions(day);
    return { day, cams: list, events: ai.dayEvents(day).map((e) => (ds[e.id] ? Object.assign(e, { desc: ds[e.id] }) : e)) };
  },
  'POST /api/recordings/delete': async (b) => cams.deleteRecordings(String(b.id), b),
  'POST /api/recordings/replay': async (b) => cams.replay(String(b.id || ''), b.t, b.prev, !!b.compat),   // 0.7.246: instant replay through the camera engine
  'POST /api/recordings/replay/stop': async (b) => cams.replayStop(b.stream),
  'POST /api/recordings/vodlog': async (b) => { console.log('[vod client]', String(b.what || '').slice(0, 40), String(b.file || '').slice(-60), JSON.stringify(b.t || {}).slice(0, 400), String(b.ua || '').slice(0, 60)); return { ok: true }; },   // 0.7.251: how long a screen took to start a recording
  'POST /api/recordings/wipe': async (b) => {
    const want = b.all ? ['all'] : Array.isArray(b.ids) && b.ids.length ? b.ids.map(String) : [String(b.id || '')];
    const r = { ok: true, cameras: 0, ids: [] };
    want.forEach((w) => { const x = cams.wipe(w); r.cameras += x.cameras; r.ids = r.ids.concat(x.ids); });
    try { if (b.all) ai.forget(null); else r.ids.forEach((i) => ai.forget(i)); } catch (e) { /* */ }
    push(); return r;
  },
  'POST /api/setup/complete': async (b) => { store.saveConfig(Object.assign({ setupDone: true }, b && b.agreed ? { agreedAt: Date.now() } : {})); return { ok: true }; },
  'POST /api/settings/internet': async (b) => {
    const patch = { internet: !!b.enabled };
    if (typeof b.externalUrl === 'string') {
      const u = b.externalUrl.trim().replace(/\/+$/, '');
      if (u && !/^https:\/\/[^\s/]+$/i.test(u)) throw new Error('Use the https address from your tunnel, like https://home.yourdomain.com');
      patch.externalUrl = u;
    }
    store.saveConfig(patch); return Object.assign({ ok: true }, patch);
  },
  'GET /api/weather': async () => cached('w' + JSON.stringify(loc()), 10 * 60e3, async () => {
    const l = loc();
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${l.lat}&longitude=${l.lon}` +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset' +
      '&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=7';
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Weather service answered ' + r.status);
    const j = await r.json();
    return { place: l.name, current: j.current, daily: j.daily };
  }),
  // Everything for the full weather page: now, 48 hours, 10 days, 15-minute rain for the next 2 hours, air quality and NWS alerts.
  'GET /api/weather/detail': async () => cached('wd' + JSON.stringify(loc()), 10 * 60e3, async () => {
    const l = loc();
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${l.lat}&longitude=${l.lon}` +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day,pressure_msl,cloud_cover,precipitation,dew_point_2m,visibility,uv_index' +
      '&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,relative_humidity_2m,uv_index,is_day,cloud_cover,snowfall' +
      '&minutely_15=precipitation,precipitation_probability,weather_code' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_probability_max,precipitation_sum,snowfall_sum,precipitation_hours,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,uv_index_max,sunrise,sunset,daylight_duration' +
      '&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=auto&forecast_days=10&forecast_hours=48&forecast_minutely_15=12';
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Weather service answered ' + r.status);
    const j = await r.json();
    let air = null, alerts = [];
    try { const a = await fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${l.lat}&longitude=${l.lon}&current=us_aqi,pm2_5,pm10,ozone,grass_pollen,ragweed_pollen,tree_pollen&timezone=auto`, { signal: AbortSignal.timeout(10000) }); if (a.ok) air = (await a.json()).current || null; } catch (e) { /* no air data */ }
    try { const n = await fetch(`https://api.weather.gov/alerts/active?point=${(+l.lat).toFixed(4)},${(+l.lon).toFixed(4)}`, { headers: { 'User-Agent': 'ValuDash (home hub)', Accept: 'application/geo+json' }, signal: AbortSignal.timeout(10000) }); if (n.ok) alerts = ((await n.json()).features || []).slice(0, 6).map((f) => ({ event: f.properties.event, headline: f.properties.headline, severity: f.properties.severity, ends: f.properties.ends || f.properties.expires, desc: String(f.properties.description || '').slice(0, 900) })); } catch (e) { /* outside the US, or NWS busy */ }
    return { place: l.name, current: j.current, hourly: j.hourly, minutely: j.minutely_15, daily: j.daily, air, alerts };
  }),
  'POST /api/climate': async (b, ctx) => { if (!mayDevice(ctx, b.id)) throw new Error('That device isn’t shared with you'); return climate.report(String(b.id || '')); },
  // Three days back, today and three days ahead, with hourly temperatures for the trend line.
  'GET /api/weather/trend': async () => cached('wt' + JSON.stringify(loc()), 30 * 60e3, async () => {
    const l = loc();
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${l.lat}&longitude=${l.lon}` +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&hourly=temperature_2m' +
      '&temperature_unit=fahrenheit&timezone=auto&past_days=3&forecast_days=4';
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Weather service answered ' + r.status);
    const j = await r.json();
    return { place: l.name, daily: j.daily, hourly: j.hourly };
  }),
  'POST /api/location': async (b) => {
    const q = String(b.query || '').trim();
    if (!q) throw new Error('Type a town or city');
    const parts = q.split(',').map((x) => x.trim());
    const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=10&language=en&format=json&name=' + encodeURIComponent(parts[0]), { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const list = j.results || [];
    const hint = (parts[1] || '').toLowerCase();
    const g = list.find((x) => hint && ((x.admin1 || '').toLowerCase().startsWith(hint) || (x.country_code || '').toLowerCase() === hint || (x.country || '').toLowerCase().startsWith(hint))) || list[0];
    if (!g) throw new Error('Could not find that place');
    const l = { name: g.name + (g.admin1 ? ', ' + g.admin1 : ''), lat: g.latitude, lon: g.longitude };
    store.saveConfig({ location: l });
    push(); return l;
  },
  'GET /api/news': async () => cached('n' + feed(), 15 * 60e3, async () => {
    const r = await fetch(feed(), { headers: { 'User-Agent': 'ValuDash/0.1' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('News feed answered ' + r.status);
    const x = await r.text();
    const source = tag(x.split(/<item[\s>]/i)[0], 'title');
    const items = x.split(/<item[\s>]|<entry[\s>]/i).slice(1, 13).map((it) => ({
      title: tag(it, 'title'),
      link: tag(it, 'link') || ((/<link[^>]*href="([^"]+)"/i.exec(it) || [])[1] || ''),
      date: tag(it, 'pubDate') || tag(it, 'updated') || tag(it, 'published')
    })).filter((i) => i.title);
    return { source, items };
  }),
  'POST /api/newsfeed': async (b) => {
    const u = String(b.url || '').trim();
    if (!/^https?:\/\//.test(u)) throw new Error('Enter a feed address starting with http');
    store.saveConfig({ newsFeed: u }); push(); return { ok: true };
  },
  'GET /api/state': async (b, ctx) => scopeState(state(), userOf(ctx.sess)),
  // Some brands' clouds (Govee, Tuya…) take a while to answer Amazon. Don't make the screen wait: after 8 s
  // say "sent" and let the next state check show the result.
  'POST /api/wled/plug': async (b) => { const m = Object.assign({}, store.config.wledPlug || {}); if (b.plug) m[String(b.id)] = String(b.plug); else if (b.plug === '') m[String(b.id)] = ''; else delete m[String(b.id)]; store.saveConfig({ wledPlug: m }); push(); return { ok: true, plug: wledPlugOf(String(b.id)) }; },
  'POST /api/device': async (b, ctx) => {
    if (!mayDevice(ctx, b.id)) throw new Error('That device isn’t shared with you');
    console.log('[control] request', b.id, JSON.stringify(b.patch || {}));
    if (lan.handles(String(b.id))) { await lan.control(String(b.id), b.patch || {}); push(); return { ok: true, lan: true }; }
    if (matterDev.handles(String(b.id))) { await matterDev.control(String(b.id), b.patch || {}); push(); return { ok: true, lan: true }; }
    if (/^grp:/.test(String(b.id))) { const r = await groupControl(String(b.id), b.patch || {}, ctx); push(); if (!r.ok) throw new Error(r.failed[0]); return r; }
    if (/^seq:/.test(String(b.id))) {   // a sequence shown as a switch
      const sid = String(b.id).slice(4), p = b.patch || {};
      if (p.on === false) await seqs.stop(sid, 'turned off from Valu Dash'); else await seqs.start(sid, 'Valu Dash switch', null, true);
      push(); return { ok: true };
    }
    if (computers.handles(String(b.id))) { await computers.control(String(b.id), b.patch || {}); push(); return { ok: true, lan: true }; }
    if (smartthings.handles(String(b.id))) { await smartthings.control(String(b.id), b.patch || {}); push(); return { ok: true, lan: true }; }
    if (wled.handles(String(b.id)) && (b.patch || {}).on !== false) await wledPowerUp(String(b.id), ctx);   // 0.7.190: switch on its plug first if the controller has no power
    if (wled.handles(String(b.id))) { await wled.control(String(b.id), b.patch || {}); push(); return { ok: true, lan: true }; }
    if (govee.handles(String(b.id))) { govee.control(String(b.id), b.patch || {}); alexa.setState(String(b.id), b.patch || {}, 20000); push(); console.log('[control] sent over Wi-Fi to Govee'); return { ok: true, lan: true }; }
    if (brands.owner(String(b.id))) {
      const t0 = Date.now();
      try { await brands.control(String(b.id), b.patch || {}); alexa.setState(String(b.id), b.patch || {}, 45000); push(); console.log('[control] sent to', brands.owner(String(b.id)), (Date.now() - t0) + ' ms'); return { ok: true }; }
      catch (e) { if (/^br:/.test(String(b.id))) throw e; console.log('[control] brand account failed:', e.message, '— using Alexa'); }
    }
    if (govee.cloudHas(String(b.id))) {
      const t0 = Date.now();
      try { await govee.cloudControl(String(b.id), b.patch || {}); alexa.setState(String(b.id), b.patch || {}, 45000); push(); console.log('[control] sent to Govee account', (Date.now() - t0) + ' ms'); return { ok: true }; }
      catch (e) { if (/^gv:/.test(String(b.id))) throw new Error('Govee didn’t answer: ' + e.message); console.log('[control] Govee account failed:', e.message, '— using Alexa'); }
    }
    const pk = Object.keys(b.patch || {});
    if (/^echo:/.test(String(b.id)) && pk.length === 1 && pk[0] === 'volume') { const fast = await spotifyVolume(ctx, String(b.id), +b.patch.volume); if (fast) { push(); return { ok: true, via: 'spotify' }; } }
    const job = alexa.control(String(b.id), b.patch || {}).then(() => { push(); return { ok: true }; });
    job.catch((e) => console.log('control', b.id, e.message));
    return Promise.race([job, new Promise((r) => setTimeout(() => r({ ok: true, pending: true }), 8000))]);
  },
  // Matter bridges
  'GET /api/matter': async () => matter.info(),
  'POST /api/matter/on': async (b) => { await matter.setOn(!!b.on); return matter.info(); },
  'POST /api/matter/bridge': async (b) => { await matter.setBridge(String(b.eco || ''), { on: b.on == null ? undefined : !!b.on, seqs: b.seqs == null ? undefined : !!b.seqs, split: b.split == null ? undefined : !!b.split }); return matter.info(); },
  'POST /api/matter/picks': async (b) => { matter.setPicks(String(b.eco || ''), Array.isArray(b.ids) ? b.ids : [], !!b.on); return matter.info(); },
  'POST /api/matter/pick': async (b) => { matter.setPick(String(b.eco || ''), String(b.id || ''), b.on == null ? null : !!b.on); return matter.info(); },
  'GET /api/listsync': async () => Object.assign(listSync.info(), { alexaLists: alexa.status.mode === 'live' ? await alexa.lists().catch(() => []) : [], googleLists: gcal.cfg().refresh ? await gcal.taskLists().catch((e) => ({ error: e.message })) : null }),
  'POST /api/listsync/group': async (b) => { listSync.setGroup(b.group || {}); return listSync.info(); },
  'POST /api/listsync/remove': async (b) => { listSync.removeGroup(String(b.id || '')); return listSync.info(); },
  'POST /api/listsync/now': async () => { await listSync.syncAll(); return listSync.info(); },
  'POST /api/listsync/add': async (b) => listSync.add(String(b.id || ''), b.text),
  'POST /api/listsync/apple': async (b) => ({ ops: listSync.apple(String(b.id || ''), b.items || []) }),
  'POST /api/listsync/apple-done': async (b) => { listSync.appleDone(String(b.id || ''), b.res || {}); return { ok: true }; },
  'GET /api/listsync/apple-groups': async () => ({ groups: listSync.groups().filter((g) => g.on && g.apple).map((g) => ({ id: g.id, name: g.name, list: g.apple })) }),
  'GET /api/lan': async () => lan.status(),
  'POST /api/lan/scan': async () => lan.scan(),
  'POST /api/lan/hue/pair': async (b) => lan.huePair(String(b.id || '')),
  'POST /api/lan/hue/forget': async (b) => { lan.hueForget(String(b.id || '')); return lan.status(); },
  'POST /api/lan/nanoleaf/pair': async (b) => lan.nlPair(String(b.ip || '')),
  'POST /api/lan/nanoleaf/forget': async (b) => { lan.nlForget(String(b.ip || '')); return lan.status(); },
  'POST /api/lan/rename': async (b) => { lan.rename(String(b.id || ''), b.name); return { ok: true }; },
  'GET /api/matter/devices': async () => matterDev.info(),
  'POST /api/matter/pair': async (b) => matterDev.pairStart(b.code, b.name),
  'POST /api/matter/unpair': async (b) => matterDev.remove(String(b.id || '')),
  'POST /api/matter/rename': async (b) => { matterDev.rename(String(b.id || ''), b.name); return matterDev.info(); },
  'POST /api/matter/qr': async (b) => { const st = matter.status[String(b.eco || '')] || {}; if (!st.qr) throw new Error('That bridge isn’t running'); return { svg: await require('qrcode').toString(st.qr, { type: 'svg', margin: 1, color: { dark: '#000000', light: '#ffffff' } }), manual: st.manual }; },
  'POST /api/matter/known': async (b) => { matter.setKnown(String(b.eco || 'apple'), Array.isArray(b.names) ? b.names : []); return { ok: true }; },
  'POST /api/matter/reset': async (b) => { const nk = String(b.eco || ''), eco = nk.split('~')[0]; if (nk.includes('~')) await matter.stopNode(nk); else await matter.stopOne(eco); try { require('fs').rmSync(require('path').join(DATA, 'matter', 'valudash-' + nk.replace(/[^A-Za-z0-9-]/g, '-')), { recursive: true, force: true }); } catch (e) { /* none */ } await matter.startOne(eco).catch(() => {}); return matter.info(); },
  // Sequences
  'GET /api/sequences': async () => ({ sequences: seqs.list(), running: [...seqs.running.keys()], active: Object.keys(seqs.active()), log: seqs.log() }),
  'POST /api/sequences/save': async (b) => ({ sequence: seqs.save(b.sequence || {}) }),
  'POST /api/sequences/remove': async (b) => { seqs.remove(String(b.id || '')); return { ok: true }; },
  'POST /api/sequences/on': async (b) => { seqs.setOn(String(b.id || ''), !!b.on); return { ok: true }; },
  'GET /api/computers': async () => Object.assign(computers.info(), { key: await computers.publicKey().catch((e) => 'Error: ' + e.message) }),
  'POST /api/computers/save': async (b) => {
    const c = computers.save(b.computer || {});
    await Promise.race([computers.poll(c).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);   // is it there? (answers within a few seconds if awake)
    const st = computers.state['pc:' + c.id] || {};
    return { computer: c, awake: !!(st.on || computers.agentOn(c)), helper: computers.agentOn(c), list: computers.info().computers };
  },
  'POST /api/computers/remove': async (b) => { computers.remove(String(b.id || '')); return computers.info(); },
  'POST /api/computers/find': async (b) => computers.find(b.host),
  'POST /api/computers/adopt': async (b) => computers.adopt(String(b.key || ''), String(b.id || '')),
  'POST /api/computers/test': async (b) => computers.test(String(b.id || '')),
  'POST /api/computers/power': async (b) => { const c = computers.get(String(b.id || '')); if (b.do === 'wake') return computers.wake(c); if (b.do === 'lock') { if (!computers.agentOn(c)) throw new Error('Lock needs the Valu Dash helper on ' + c.name); computers.sendAgent(c, 'lock'); return { ok: true }; } return computers.off(c, ['sleep', 'shutdown', 'restart'].includes(b.do) ? b.do : c.off); },
  'POST /api/sequences/stop': async (b) => seqs.stop(String(b.id || ''), 'turned off in Valu Dash'),
  'GET /api/sequences/audit': async () => seqs.audit(),
  'GET /api/notify': async (b, ctx) => { const u = ctx.sess.user; return notify.info(u, can(ctx.sess, 'admin'), (id) => notify.canSee(u, id)); },
  'POST /api/notify/seen': async (b, ctx) => { notify.markSeen(ctx.sess.user); return { ok: true }; },
  'POST /api/notify/clear': async (b, ctx) => { notify.clearFor(ctx.sess.user); return { ok: true }; },
  'POST /api/notify/rule': async (b) => ({ rule: notify.saveRule(b.rule || {}), rules: notify.rules() }),
  'POST /api/notify/cam': async (b) => ({ camAllow: notify.setCamAllow(String(b.cam || ''), Array.isArray(b.groups) ? b.groups.map(String) : null) }),
  'POST /api/notify/rule/remove': async (b) => { notify.removeRule(String(b.id || '')); return { rules: notify.rules() }; },
  'POST /api/notify/sub': async (b, ctx) => { notify.addSub(ctx.sess.user, b.sub, b.name); return { ok: true }; },
  'POST /api/notify/unsub': async (b) => { notify.removeSub(String(b.endpoint || '')); return { ok: true }; },
  'POST /api/notify/token': async (b, ctx) => { notify.addToken(ctx.sess.user, String(b.token || ''), b.env, b.name); return { ok: true }; },
  'POST /api/notify/apns': async (b) => { notify.setApns(b); return { ok: true }; },
  'POST /api/notify/mute': async (b, ctx) => { notify.setMute(ctx.sess.user, +b.until || 0); return { ok: true }; },
  'POST /api/notify/test': async (b, ctx) => { const c = cams.all()[0]; return { alert: notify.send(null, 'doorbell', { cam: null, name: (c && c.name) || 'Front door', t: Date.now() }, ctx.sess.user) }; },
  'POST /api/sequences/run': async (b) => seqs.start(String(b.id || ''), 'button', null, !!b.force),
  'POST /api/sequences/check': async (b) => { const s = seqs.clean(b.sequence || {}); const T = await seqs.temps(); return { pass: await seqs.check(s, T), temps: T }; },
  'POST /api/sequences/build': async (b) => seqs.build(String(b.text || '')),
  'POST /api/routine': async (b, ctx) => { if (!mayRoutine(ctx, b.id)) throw new Error('That routine isn’t shared with you'); await alexa.runRoutine(String(b.id)); return { ok: true }; },
  // Talk to Dash: say a reply on chosen voice speakers (in Dash's voice) and Alexa devices (Alexa reads it)
  'GET /api/talk/targets': async () => ({ speakers: sats().map((x) => ({ id: x.id, name: x.name, online: !!x.seen && Date.now() - x.seen < 120e3 })) }),
  'POST /api/talk/broadcast': async (b, ctx) => {
    const text = String(b.text || '').trim().slice(0, 500); if (!text) throw new Error('Nothing to say');
    const ids = Array.isArray(b.sats) ? b.sats.map(String) : [], list = sats().filter((x) => ids.includes(x.id)), out = { sats: 0 };
    if (list.length) {
      const u = await voice.speak(text, b.voice || voice.forUser(ctx.sess && ctx.sess.user).voice, 'wav');
      if (!u) throw new Error('The voice engine isn’t running — start it on the server with: docker compose --profile voice up -d');
      const clip = u.split('id=')[1]; list.forEach((x) => satQueue(x.id, { clip, text: ascii(text), t: Date.now() })); out.sats = list.length;
    }
    if (Array.isArray(b.alexa) && b.alexa.length) out.alexa = await alexa.announce(text, expandGroups(b.alexa.map(String)), b.mode === 'announce' ? 'announce' : 'speak');
    return out;
  },
  'POST /api/announce': async (b) => {
    const text = String(b.text || '').trim().slice(0, 500);
    if (!text) throw new Error('Type a message first');
    if (b.phone) alexa.phone(text, 'Announcement').catch((e) => console.log('[phone]', e.message));
    if (!(Array.isArray(b.ids) && b.ids.length) && b.phone) return { sent: 0, failed: 0, phone: true };
    return alexa.announce(text, expandGroups(Array.isArray(b.ids) ? b.ids.map(String) : []), b.mode);
  },
  'POST /api/cameras/ptzinfo': async (b) => { const c = (cams.cfg.custom || []).find((x) => x.id === String(b.id)); if (!c) return { ptz: false }; const i = await ptz.info(c.id, c.url); return { ptz: !!i.ptz, presets: (i.presets || []).map((p) => ({ token: p.token, name: p.name })) }; },
  'POST /api/cameras/ptz': async (b) => { const c = (cams.cfg.custom || []).find((x) => x.id === String(b.id)); if (!c) throw new Error('Only added cameras can pan and tilt'); if (b.preset) await ptz.preset(c.id, c.url, String(b.preset)); else if (b.hold === 'start') await ptz.start(c.id, c.url, String(b.dir)); else if (b.hold === 'stop') await ptz.stop(c.id, c.url); else await ptz.move(c.id, c.url, String(b.dir), b.ms); return { ok: true }; },
  'GET /api/insights': async (b, ctx) => { const days = 7; const r = insights.report(days); return r; },
  'GET /api/llm': async () => Object.assign(await insights.llm(), { url: insights.llmUrl(), model: (store.config.insights || {}).model || null, recommended: [{ name: 'qwen2.5:7b', size: '4.7 GB', note: 'Best for home reports and routine ideas (recommended)' }, { name: 'llama3.2:3b', size: '2.0 GB', note: 'Smaller and faster, for slower computers' }, { name: 'gemma2:9b', size: '5.4 GB', note: 'Bigger, a little smarter, needs more memory' }] }),
  'POST /api/llm/pull': async (b) => insights.pull(String(b.model || 'qwen2.5:7b').replace(/[^\w.:\/-]/g, '')),
  'POST /api/llm/report': async (b) => insights.aiReport(insights.report(+b.days || 7), alexa.routines || []),
  'POST /api/insights/settings': async (b) => { const c = Object.assign({}, store.config.insights || {}); if (b.rate != null) c.rate = Math.max(0, Math.min(2, +b.rate || 0)); if (b.model) c.model = String(b.model); if (b.ollama) c.ollama = String(b.ollama).trim(); store.saveConfig({ insights: c }); return c; },
  'GET /api/schedules': async () => ({ schedules: insights.schedules() }),
  'POST /api/schedules/save': async (b) => ({ schedule: insights.saveSchedule(b) }),
  'POST /api/schedules/remove': async (b) => { insights.removeSchedule(String(b.id)); return { ok: true }; },
  'POST /api/phone': async (b) => { await alexa.phone(b.text, b.title); return { ok: true }; },
  'GET /api/phonealerts': async () => ({ alerts: phoneAlerts(), queued: (store.config.phoneQueue || []).length }),
  'POST /api/phonealerts': async (b) => { const a = phoneAlerts(); Object.keys(a).forEach((k) => { if (k in (b || {})) a[k] = !!b[k]; }); store.saveConfig({ phoneAlerts: a }); return { alerts: a }; },
  'GET /api/voice': async (b, ctx) => voice.info(ctx.sess && ctx.sess.user),
  'GET /api/voice/voices': async () => ({ voices: await voice.voices() }),
  'POST /api/voice/settings': async (b, ctx) => voice.save(b, ctx.sess && ctx.sess.user),
  'POST /api/voice/turn': async (b, ctx) => voice.turn(Object.assign({ quick: true }, b), { sess: ctx.sess, user: { name: ctx.sess && ctx.sess.user }, req: ctx.req }),
  'GET /api/satellites': async () => ({ satellites: sats().map(satPublic), pending: satPending(), firmware: (() => { try { return JSON.parse(fs.readFileSync(path.join(PUBLIC, 'firmware', 'voice-speaker', 'manifest.json'), 'utf8')).version || true; } catch (e) { return null; } })() }),
  'POST /api/satellites/scan': async () => {
    try { const d = require('dgram').createSocket('udp4'); d.bind(() => { d.setBroadcast(true); const msg = Buffer.from(JSON.stringify({ valu: 1, port: PORT, name: store.config.homeName || 'Valu Dash' }));
      d.send(msg, 47898, '255.255.255.255', () => setTimeout(() => { try { d.send(msg, 47898, '255.255.255.255', () => d.close()); } catch (e) { d.close(); } }, 800)); }); } catch (e) { /* no broadcast here */ }
    await new Promise((ok) => setTimeout(ok, 3000)); return { pending: satPending(), satellites: sats().map(satPublic) };
  },
  'POST /api/satellites/claim': async (b, ctx) => {   // the 6-digit code shown on a new speaker's screen
    const P = SAT_PEND.get(String(b.mac || '')); if (!P || P.got) throw new Error('That speaker isn’t waiting any more — restart it');
    if (String(b.code || '').replace(/\D/g, '') !== P.code) throw new Error('That code doesn’t match the one on the speaker’s screen');
    const r = await routes['POST /api/satellites/add']({ name: b.name || 'Voice speaker', room: b.room, user: b.user }, ctx);
    P.got = { token: r.token }; satSave(sats().map((x) => x.id === r.satellite.id ? Object.assign({}, x, { mac: P.mac }) : x)); return { satellite: r.satellite };
  },
  'POST /api/satellites/add': async (b, ctx) => {
    const name = String(b.name || '').trim().slice(0, 40) || 'Voice speaker', user = String(b.user || (ctx.sess && ctx.sess.user) || '');
    if (!users().some((u) => u.username === user)) throw new Error('Pick who this speaker acts as');
    const token = crypto.randomBytes(18).toString('base64url'), x = { id: 'sat' + crypto.randomBytes(4).toString('hex'), name, room: b.room ? String(b.room) : null, user, tok: sha(token), created: Date.now() };
    Object.assign(x, satEff(x), { settings: Object.assign({}, SAT_DEF) });
    satSave(sats().concat([x])); return { satellite: satPublic(x), token };
  },
  'POST /api/satellites/save': async (b) => {
    const L = sats().map((x) => { if (x.id !== String(b.id)) return x; const y = Object.assign({}, x);
      if (b.name != null) y.name = String(b.name).trim().slice(0, 40) || y.name; if ('room' in b) y.room = b.room ? String(b.room) : null;
      if (b.user && users().some((u) => u.username === String(b.user))) y.user = String(b.user);
      if ('voice' in b) y.voice = b.voice ? String(b.voice).slice(0, 80) : null;
      if (b.settings && typeof b.settings === 'object') { const st = satSettings(y), q = b.settings;
        if ('wake' in q) st.wake = q.wake ? String(q.wake).slice(0, 40) : null;
        if (q.volume != null) st.volume = Math.max(0, Math.min(100, Math.round(+q.volume || 0)));
        if (q.sense != null) st.sense = Math.max(1, Math.min(3, Math.round(+q.sense || 2)));
        if (q.led != null) st.led = Math.max(0, Math.min(100, Math.round(+q.led || 0)));
        if (q.screen != null && /^(on|dim|off)$/.test(q.screen)) st.screen = q.screen;
        if ('speak' in q) st.speak = !!q.speak; if ('chime' in q) st.chime = !!q.chime; y.settings = st; }
      if (b.mix && typeof b.mix === 'object') { y.mix = Object.assign({}, y.mix); ['friendly', 'sarcastic', 'mean', 'funny', 'formal'].forEach((t) => { if (b.mix[t] != null) y.mix[t] = Math.max(0, Math.min(3, Math.round(+b.mix[t] || 0))); }); }
      return y; });
    satSave(L); return { ok: true };
  },
  'POST /api/satellites/token': async (b) => {   // a new token (the old one stops working) — for re-flashing a speaker
    const token = crypto.randomBytes(18).toString('base64url'); satSave(sats().map((x) => x.id === String(b.id) ? Object.assign({}, x, { tok: sha(token) }) : x)); return { token };
  },
  'POST /api/satellites/test': async (b, ctx) => { const x = sats().find((y) => y.id === String(b.id)); if (!x) throw new Error('Unknown speaker'); const r = await voice.turn({ text: 'what’s the weather', voice: satEff(x).voice || undefined, mix: satEff(x).mix }, { sess: { user: x.user }, user: { name: x.user }, req: ctx.req }); return { reply: r.reply, audio: r.audio }; },
  'POST /api/satellites/remove': async (b) => { satSave(sats().filter((x) => x.id !== String(b.id))); return { ok: true }; },
  'POST /api/voice/say': async (b, ctx) => ({ audio: await voice.speak(String(b.text || 'Hello, I am Dash.').slice(0, 300), b.voice) }),
  'POST /api/agent': async (b, ctx) => agent.run(b.text, ctx, b.echo ? String(b.echo) : null, b.ai !== false),
  'POST /api/command': async (b) => {
    const text = String(b.text || '').trim().slice(0, 300);
    if (!text) throw new Error('Type a command first');
    await alexa.command(String(b.id), text); return { ok: true };
  },
  'POST /api/device/look': async (b, ctx) => {
    const id = String(b.id || ''); if (!id) throw new Error('Missing device');
    // 0.7.205: everyone who can use devices can change a device's picture (shared — all people see the same one);
    // renaming, "show it as" and moving rooms still need "manage".
    if (ctx && ctx.sess && !can(ctx.sess, 'manage') && ['label', 'as', 'room'].some((f) => f in b)) throw new Error('Only people who can manage devices can rename or move them');
    const pl = store.layout.placements = store.layout.placements || {}, p = Object.assign({}, pl[id] || {});
    if ('look' in b) { if (b.look && /^[a-z-]{2,20}$/.test(b.look)) p.look = b.look; else delete p.look; }
    if ('label' in b && cams.all().some((c) => c.id === id) && String(b.label || '').trim()) { cams.rename(id, b.label).catch((e) => console.log('[cameras] rename', e.message)); delete p.label; }
    else if ('label' in b) { const l = String(b.label || '').trim().slice(0, 40); if (l) p.label = l; else delete p.label; }
    if ('as' in b) { if (AS_TYPES[b.as]) p.as = b.as; else delete p.as; }
    if ('pic' in b) { if (b.pic && /^[a-z0-9]{2,24}$/.test(b.pic)) p.pic = b.pic; else delete p.pic; }
    if ('room' in b) { const rid = b.room ? String(b.room) : null; if (rid && !(store.layout.rooms || []).some((r) => r.id === rid)) throw new Error('No such room'); p.room = rid; }   // the apps move one device without resending the whole layout
    pl[id] = p; store.saveLayout(store.layout); push(); return { ok: true };
  },
  'GET /api/music': async () => alexa.musicTargets(),
  'POST /api/beta/speaker-group': async (b) => alexa.makeSpeakerGroup(b.name, b.speakers),
  'POST /api/music': async (b) => { const ts = Array.isArray(b.targets) && b.targets.length ? b.targets.map(String) : [String(b.target)]; const res = await Promise.allSettled(ts.map((t) => alexa.playMusic(t, b.provider, b.text))); const bad = res.filter((r) => r.status === 'rejected'); if (bad.length === ts.length) throw bad[0].reason; return { ok: true, failed: bad.length }; },
  'GET /api/media/amazon-playlists': async () => ({ playlists: await alexa.amazonPlaylists() }),
  'GET /api/media': async () => { const [providers, playing] = await Promise.all([alexa.musicProviders().catch(() => []), alexa.nowPlaying().catch(() => [])]); return Object.assign(alexa.musicTargets(), { providers, playing }); },
  'POST /api/media/cmd': async (b) => { const ids = expandGroups([String(b.id)]); await Promise.all(ids.map((id) => alexa.mediaCmd(id, String(b.cmd), b.value).catch((e) => { if (ids.length === 1) throw e; }))); return { ok: true }; },
  'POST /api/tv/status': async (b) => Object.assign(await firetv.status(String(b.id)), { sleepAt: tvSleep.has(String(b.id)) ? tvSleep.get(String(b.id)).at : null }),
  'POST /api/tv/key': async (b) => { await firetv.key(String(b.id), String(b.key)); return { ok: true }; },
  // Sleep timer: the hub turns the TV off after N minutes (0 cancels). Kept in memory, so a hub restart clears it.
  'POST /api/tv/sleep': async (b) => {
    const id = String(b.id), min = Math.max(0, Math.min(600, +b.minutes || 0)); tvSleep.has(id) && clearTimeout(tvSleep.get(id).t); tvSleep.delete(id);
    if (!min) return { ok: true, at: null };
    const at = Date.now() + min * 60e3; tvSleep.set(id, { at, t: setTimeout(() => { tvSleep.delete(id); firetv.key(id, 'sleep').catch((e) => console.log('[tv] sleep timer:', e.message)); }, min * 60e3) });
    return { ok: true, at };
  },
  'POST /api/tv/app': async (b) => { await firetv.launch(String(b.id), String(b.pkg), b.name); return { ok: true }; },
  'POST /api/tv/type': async (b) => { await firetv.type(String(b.id), b.text); return { ok: true }; },
  'POST /api/tv/connect': async (b) => firetv.connect(String(b.id), b.ip),
  'POST /api/tv/forget': async (b) => { firetv.forget(String(b.id)); return { ok: true }; },
  // Rebuild pictures: forget every hand-picked picture so each device goes back to the automatic one for what it is.
  'POST /api/device/pics-reset': async (b) => {
    const pl = store.layout.placements = store.layout.placements || {}; let n = 0;
    const oldOnly = !!(b && b.oldOnly);   // only the pictures from before the new render set (old named ones like 'strip'); new x/c/r picks stay
    Object.keys(pl).forEach((k) => { const p = pl[k]; if (!p) return; if (oldOnly) { if (p.pic && (!/^([xcrl]\d{3}|n\d\do?)$/.test(p.pic) || /^x(03[0-9]|04[5-8]|13[2-9])$/.test(p.pic))) { delete p.pic; n++; } if (p.look) { delete p.look; n++; } return; } if (p.pic || p.look) { delete p.pic; delete p.look; n++; } });
    store.saveLayout(store.layout); push(); return { ok: true, cleared: n };
  },
  'POST /api/device/same': async (b) => {   // fold a duplicate device into the one to keep (as = '' undoes it)
    const id = String(b.id || ''), as = String(b.as || ''); if (!id) throw new Error('Missing device'); if (as === id) throw new Error('Pick a different device');
    if (as) { const sv = shown(), every = sv.visible.concat(sv.hidden), A = every.find((x) => x.id === id), B = every.find((x) => x.id === as); if (A && B && noMerge(A, B)) throw new Error('A WLED light and a plug (or a light and a plug) are separate devices — they can’t be merged'); }
    const pl = store.layout.placements = store.layout.placements || {};
    pl[id] = Object.assign({}, pl[id] || {}); if (as) pl[id].sameAs = as; else delete pl[id].sameAs;
    store.saveLayout(store.layout); push(); return { ok: true };
  },
  'POST /api/device/hide': async (b) => {
    const id = String(b.id || ''); if (!id) throw new Error('Missing device');
    const pl = store.layout.placements = store.layout.placements || {};
    pl[id] = Object.assign({}, pl[id] || {}, { hidden: !!b.hidden }); if (!b.hidden) delete pl[id].sameAs;
    store.saveLayout(store.layout); push(); return { ok: true };
  },
  // Rooms, one change at a time (the native apps use these so they never resend the whole floor plan)
  'POST /api/rooms/rename': async (b) => { const r = (store.layout.rooms || []).find((x) => x.id === String(b.id)); if (!r) throw new Error('No such room'); const n = String(b.name || '').trim().slice(0, 60); if (!n) throw new Error('Type a name'); if ((store.layout.rooms || []).some((x) => x.id !== r.id && roomKey(x.name) === roomKey(n))) throw new Error('There’s already a room called ' + n + ' — pick another name'); r.name = n; store.saveLayout(store.layout); push(); return { ok: true }; },
  'POST /api/rooms/order': async (b) => { const ids = (Array.isArray(b.ids) ? b.ids : []).map(String), R = store.layout.rooms || []; store.layout.rooms = ids.map((id) => R.find((x) => x.id === id)).filter(Boolean).concat(R.filter((x) => !ids.includes(x.id))); store.saveLayout(store.layout); push(); return { ok: true }; },
  'POST /api/rooms/add': async (b) => { const n = String(b.name || '').trim().slice(0, 60); if (!n) throw new Error('Type a name'); if ((store.layout.rooms || []).some((x) => roomKey(x.name) === roomKey(n))) throw new Error('There’s already a room called ' + n); const R = store.layout.rooms = store.layout.rooms || []; const id = 'r' + Date.now().toString(36); const y = R.reduce((m, x) => Math.max(m, (+x.y || 0) + (+x.h || 0)), 0); R.push({ id, name: n, x: 0, y: y + 20, w: 240, h: 180 }); store.saveLayout(store.layout); push(); return { ok: true, id }; },
  'POST /api/layout': async (b) => {
    const oldPl = store.layout.placements || {};
    if (b.placements && typeof b.placements === 'object') Object.keys(oldPl).forEach((k) => { const keep = {}; ['hidden', 'look', 'label', 'as', 'pic', 'sameAs'].forEach((f) => { if (oldPl[k][f] != null) keep[f] = oldPl[k][f]; }); if (Object.keys(keep).length) b.placements[k] = Object.assign({}, b.placements[k] || oldPl[k], keep); });
    store.saveLayout({ rooms: (Array.isArray(b.rooms) ? b.rooms : []).map((r) => ({ id: String(r.id), name: String(r.name || 'Room').slice(0, 60), x: +r.x || 0, y: +r.y || 0, w: +r.w || 0, h: +r.h || 0, icon: /^[a-z]{2,12}$/.test(r.icon || '') ? r.icon : undefined, hidden: r.hidden ? true : undefined, rts: Array.isArray(r.rts) ? r.rts.slice(0, 200).map(String) : undefined, seqs: Array.isArray(r.seqs) ? r.seqs.slice(0, 100).map(String) : undefined })), placements: b.placements && typeof b.placements === 'object' ? b.placements : {}, images: store.layout.images || {} });
    mergeDupRooms();
    push(); return { ok: true };
  },
  'POST /api/image': async (b, ctx) => {
    let id = String(b.id || '').slice(0, 200);
    if (b.scope === 'client') id = 'c:' + ctx.sess.client + ':' + id;   // this screen's own wallpapers / home photo
    if (!id) throw new Error('Missing device');
    const images = store.layout.images || {};
    const old = images[id];
    if (old && old.file) { try { fs.unlinkSync(path.join(IMG, old.file)); } catch (e) { /* gone */ } }
    if (!b.data) { delete images[id]; store.saveLayout(Object.assign({}, store.layout, { images })); push(); return { ok: true }; }
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data));
    if (!m) throw new Error('Unsupported picture format');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6e6) throw new Error('Picture is too large');
    const file = crypto.createHash('sha1').update(id).digest('hex').slice(0, 14) + '-' + Date.now().toString(36) + (m[1] === 'png' ? '.png' : '.jpg');
    fs.writeFileSync(path.join(IMG, file), buf);
    images[id] = { url: '/img/' + file, file, auto: !!b.auto, at: Date.now(), mode: b.mode === 'cut' ? 'cut' : 'photo', tint: /^#[0-9a-f]{6}$/i.test(b.tint || '') ? b.tint : null };
    store.saveLayout(Object.assign({}, store.layout, { images }));
    push(); return { url: images[id].url };
  },
  // forget pictures an automatic lookup chose (marked auto, or saved in the last 3 days by the first version of it)
  'POST /api/image/reset-auto': async (b) => {
    const images = store.layout.images || {}, ids = [], cut = Date.now() - 3 * 864e5;
    Object.keys(images).forEach((id) => {
      if (/^c:/.test(id)) return; const im = images[id] || {}; let at = im.at || 0;
      if (!at && im.file) { const m = /-([0-9a-z]+)\.(png|jpg)$/.exec(im.file); at = m ? parseInt(m[1], 36) : 0; }
      // legacy: pictures from before Valu Dash marked which ones it found itself (the old web-photo pass) — the built-in ones are better now
      if (im.auto || (b && b.legacy && !('auto' in im)) || (!(b && b.autoOnly) && !('auto' in im) && at > cut)) { try { fs.unlinkSync(path.join(IMG, im.file)); } catch (e) { /* gone */ } delete images[id]; ids.push(id); }
    });
    store.saveLayout(Object.assign({}, store.layout, { images })); push(); return { ids };
  },
  'GET /api/wled': async () => wled.status(),
  'POST /api/wled/add': async (b) => { const r = await wled.add(b.ip); push(); return r; },
  'POST /api/wled/scan': async () => { const r = await wled.scan(); push(); return r; },
  'POST /api/wled/remove': async (b) => { const r = wled.remove(String(b.id)); push(); return r; },
  'POST /api/wled/details': async (b, ctx) => { if (!mayDevice(ctx, b.id)) throw new Error('That device isn’t shared with you'); return wled.details(String(b.id)); },
  'POST /api/homeicon': async (b) => {
    const k = String(b.key || ''), d = String(b.data || '');
    if (!/^[a-z0-9-]{1,40}$/.test(k) || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(d) || d.length > 400000) throw new Error('Bad icon');
    const dir = path.join(DATA, 'homeicons'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, k + '.png'), Buffer.from(d.split(',')[1], 'base64')); return { url: '/homeicon/' + k + '.png' };
  },
  'POST /api/calendars/add': async (b, ctx) => { const r = await calendars.add(b, ctx.sess.user, permsOf(userOf(ctx.sess)).includes('manage') || ['owner', 'admin'].includes(roleOf(userOf(ctx.sess)))); push(); return r; },
  'POST /api/calendars/remove': async (b, ctx) => { const r = calendars.remove(String(b.id), ctx.sess.user, ['owner', 'admin'].includes(roleOf(userOf(ctx.sess)))); push(); return r; },
  'POST /api/calendars/update': async (b, ctx) => { const r = calendars.update(b, ctx.sess.user, ['owner', 'admin'].includes(roleOf(userOf(ctx.sess)))); push(); return r; },
  // Control Room bookmarks: a moment worth coming back to, with a note
  'GET /api/bookmarks': async () => ({ bookmarks: (store.config.bookmarks || []).slice(-500).reverse() }),
  'POST /api/bookmarks/add': async (b, ctx) => {
    const l = (store.config.bookmarks || []).slice(-499);
    const bm = { id: 'bm' + Date.now().toString(36), t: +b.t || Date.now(), cams: Array.isArray(b.cams) ? b.cams.slice(0, 32).map(String) : [], note: String(b.note || '').slice(0, 300), by: ctx && ctx.sess ? ctx.sess.user : '' };
    l.push(bm); store.saveConfig({ bookmarks: l }); return { ok: true, bookmark: bm };
  },
  'POST /api/bookmarks/remove': async (b) => { store.saveConfig({ bookmarks: (store.config.bookmarks || []).filter((x) => x.id !== String(b.id)) }); return { ok: true }; },
  'POST /api/calendars/range': async (b) => {
    const from = +b.from || Date.now(), to = Math.min(+b.to || from + 31 * 864e5, from + 100 * 864e5);
    const ev = calendars.range(from, to).concat(await gcal.range(from, to).catch(() => []));
    ev.sort((x, y) => x.start - y.start || (y.allDay - x.allDay));
    return { from, to, events: ev.slice(0, 3000) };
  },
  'POST /api/calendars/refresh': async () => { await Promise.all([calendars.refresh(), gcal.refresh()]); return calendars.view(30); },
  'GET /api/gcal': async () => gcal.status(),
  'GET /api/pics': async () => ({ pics: pics.catalogue() }),
  'GET /api/st': async () => smartthings.status(),
  'POST /api/st/client': async (b) => smartthings.setClient(b),
  'POST /api/st/auth': async (b) => smartthings.authUrl(b.back),
  'POST /api/st/easy': async (b) => { const r = await smartthings.easySetup(b.token, b.back); push(); return r; },
  'POST /api/st/token': async (b) => { const r = await smartthings.usePat(b.token); push(); return r; },
  'POST /api/st/refresh': async () => { await smartthings.refresh(true); push(); return smartthings.status(); },
  'POST /api/st/disconnect': async () => { const r = smartthings.disconnect(); push(); return r; },
  'GET /api/spotify': async (b, ctx) => spotify.status(ctx.sess.user),
  'POST /api/spotify/client': async (b) => spotify.setClient(b),
  'POST /api/spotify/auth': async (b) => spotify.authUrl(b && b.redirect),
  'POST /api/spotify/finish': async (b, ctx) => spotify.finish(ctx.sess.user, b.url, b.redirect),
  'POST /api/spotify/signout': async (b, ctx) => spotify.signOut(ctx.sess.user),
  'POST /api/spotify/cmd': async (b, ctx) => spotify.cmd(ctx.sess.user, String(b.cmd || '')),
  'POST /api/spotify/share': async (b, ctx) => spotify.share(ctx.sess.user, !!b.on),
  'GET /api/spotify/devices': async (b, ctx) => ({ devices: await spotify.devices(ctx.sess.user) }),
  'POST /api/spotify/play': async (b, ctx) => spotify.playOn(ctx.sess.user, b.device, b.text),
  'GET /api/spotify/now': async (b, ctx) => spotify.now(ctx.sess.user),
  'POST /api/spotify/tracks': async (b, ctx) => spotify.tracks(ctx.sess.user, b.id),
  'GET /api/spotify/playlists': async (b, ctx) => ({ playlists: await spotify.playlists(ctx.sess.user) }),
  // each person's own saved music (favourites), so family members don't see each other's
  // each person's own favourites, plus what they last played and where — the same on every device they sign in on
  'POST /api/health/profile': async (b, ctx) => ({ profile: health.setProfile(ctx.sess.user, b) }),
  'POST /api/health/plan': async (b, ctx) => ({ plan: await health.makePlan(ctx.sess.user, b.ai) }),
  'POST /api/health/log': async (b, ctx) => ({ log: health.log(ctx.sess.user, b) }),
  'POST /api/health/weight': async (b, ctx) => ({ weights: health.addWeight(ctx.sess.user, b.lb) }),
  'GET /api/health/video': async (b, ctx) => health.video(new URL(ctx.req.url, 'http://x').searchParams.get('q')),
  'POST /api/health/med': async (b, ctx) => ({ med: health.setMed(ctx.sess.user, b) }),
  'POST /api/health/take': async (b, ctx) => ({ taken: health.take(ctx.sess.user, b) }),
  'POST /api/health/apple': async (b, ctx) => health.apple(ctx.sess.user, b),
  'GET /api/health/coach': async (b, ctx) => ({ say: health.coachLine(ctx.sess.user) }),
  'POST /api/health/food': async (b, ctx) => ({ added: await health.addFood(ctx.sess.user, b, b.barcode ? 'barcode' : 'typed') }),
  'GET /api/health/day': async (b, ctx) => health.dayView(ctx.sess.user, new URL(ctx.req.url, 'http://x').searchParams.get('d')),
  'POST /api/health/food/edit': async (b, ctx) => ({ list: health.editFood(ctx.sess.user, b) }),
  'POST /api/health/food/lookup': async (b) => (b.barcode ? { items: [await health.food.barcode(b.barcode)] } : { items: await health.food.parse(String(b.text || '')) }),
  'POST /api/health/claim': async (b, ctx) => health.claim(ctx.sess.user, b),
  'POST /api/health/report': async (b, ctx) => health.sendReport(ctx.sess.user, b.d, b.mail ? 'mail' : 'now'),
  'GET /api/health/mail': async () => health.mailInfo(),
  'POST /api/health/mail': async (b, ctx) => { const r = health.setMail(b); if (b.test) await require('./mail').send(store.config.mail, { to: String(b.test), subject: 'Valu Dash test email', text: 'Email from your Valu Dash hub works.' }); return r; },
  'GET /api/health/vision': async () => health.visionCheck(),
  'POST /api/health/vision': async (b) => { if (b.model) store.saveConfig({ healthCfg: Object.assign({}, store.config.healthCfg || {}, { visionModel: String(b.model).replace(/[^\w.:\/-]/g, '').slice(0, 60) }) }); return b.install ? health.visionInstall() : health.visionCheck(); },
  'GET /api/me/music': async (b, ctx) => { const st = ((store.config.musicState || {})[ctx.sess.user]) || {}; return { favs: ((store.config.musicFavs || {})[ctx.sess.user]) || [], last: st.last || null, targets: st.targets || null, prov: st.prov || null }; },
  'POST /api/me/music': async (b, ctx) => {
    const u = ctx.sess.user, out = {};
    if (Array.isArray(b.favs)) { const all = Object.assign({}, store.config.musicFavs || {}); all[u] = b.favs.slice(0, 60).map((f) => Object.assign({ q: String(f.q || '').slice(0, 120), p: String(f.p || 'SPOTIFY').slice(0, 20) }, f.n ? { n: String(f.n).slice(0, 80) } : {})).filter((f) => f.q); out.musicFavs = all; }
    if (b.state && typeof b.state === 'object') { const all = Object.assign({}, store.config.musicState || {}), x = b.state; all[u] = { last: x.last && x.last.q ? { q: String(x.last.q).slice(0, 120), p: String(x.last.p || 'SPOTIFY').slice(0, 20), at: +x.last.at || Date.now() } : null, targets: Array.isArray(x.targets) ? x.targets.slice(0, 8).map((t) => String(t).slice(0, 80)) : null, prov: x.prov ? String(x.prov).slice(0, 20) : null }; out.musicState = all; }
    if (Object.keys(out).length) store.saveConfig(out);
    return { favs: ((store.config.musicFavs || {})[u]) || [] };
  },
  'GET /api/looks': async () => ({ looks: store.config.looks || [] }),
  'POST /api/looks/save': async (b) => {
    const name = String(b.name || '').trim().slice(0, 40); if (!name) throw new Error('Give the look a name');
    const p = b.patch || {}, patch = {};
    ['on'].forEach((k) => { if (typeof p[k] === 'boolean') patch[k] = p[k]; });
    ['level', 'kelvin', 'preset', 'effect', 'palette', 'speed'].forEach((k) => { if (p[k] != null && isFinite(+p[k])) patch[k] = +p[k]; });
    if (/^#[0-9a-f]{6}$/i.test(p.color || '')) patch.color = p.color;
    if (typeof p.fx === 'string' && /^[a-z]{2,20}$/.test(p.fx)) patch.fx = p.fx;
    const l = (store.config.looks || []).filter((x) => !(x.dev === String(b.dev) && x.name.toLowerCase() === name.toLowerCase()));
    l.push({ id: 'lk' + Date.now().toString(36), dev: String(b.dev), name, patch });
    store.saveConfig({ looks: l.slice(-200) }); return { ok: true, looks: l };
  },
  'POST /api/looks/remove': async (b) => { const l = (store.config.looks || []).filter((x) => x.id !== String(b.id)); store.saveConfig({ looks: l }); return { ok: true, looks: l }; },
  'POST /api/gcal/client': async (b) => gcal.setClient(b),
  'POST /api/gcal/auth': async (b) => gcal.authUrl(b.back),
  'POST /api/gcal/finish': async (b) => { const r = await gcal.finish(b.url); push(); return r; },
  'POST /api/gcal/pick': async (b) => { const r = await gcal.pick(b.ids); push(); return r; },
  'POST /api/gcal/disconnect': async () => { const r = gcal.disconnect(); push(); return r; },
  'POST /api/gcal/event': async (b) => { const r = await gcal[b.del ? 'remove' : b.id ? 'update' : 'create'](b); push(); return r; },
  // product photos for a device: DuckDuckGo images, Bing as a fallback
  'POST /api/photosearch': async (b, ctx) => {
    const q = String(b.q || '').trim().slice(0, 120);
    if (!q) throw new Error('Type what to look for');
    const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' };
    const out = [], why = [], onlyCommons = b.source === 'commons';
    if (!onlyCommons) try {
      const h = await (await fetch('https://duckduckgo.com/?q=' + encodeURIComponent(q) + '&iax=images&ia=images', { headers: UA, signal: AbortSignal.timeout(10000) })).text();
      const vqd = (/vqd=["']?([\d-]+)/.exec(h) || [])[1];
      if (vqd) {
        const j = await (await fetch('https://duckduckgo.com/i.js?l=us-en&o=json&f=,,,,,&p=1&q=' + encodeURIComponent(q) + '&vqd=' + vqd, { headers: Object.assign({ Referer: 'https://duckduckgo.com/', Accept: 'application/json' }, UA), signal: AbortSignal.timeout(10000) })).json();
        (j.results || []).slice(0, 24).forEach((r) => out.push({ thumb: r.thumbnail, url: r.image, title: r.title || '' }));
      }
    } catch (e) { why.push('DuckDuckGo: ' + e.message); }
    if (!out.length && !onlyCommons) {
      try {
        const h = await (await fetch('https://www.bing.com/images/search?form=HDRSC2&first=1&q=' + encodeURIComponent(q), { headers: UA, signal: AbortSignal.timeout(10000) })).text();
        const re = /murl&quot;:&quot;(.*?)&quot;.*?turl&quot;:&quot;(.*?)&quot;/g; let m;
        while ((m = re.exec(h)) && out.length < 24) { const tm = /&quot;t&quot;:&quot;(.*?)&quot;/.exec(h.slice(m.index, m.index + 3000)); out.push({ url: m[1].replace(/&amp;/g, '&'), thumb: m[2].replace(/&amp;/g, '&'), title: tm ? tm[1] : '' }); }
      } catch (e) { why.push('Bing: ' + e.message); }
    }
    // Wikimedia Commons: a stable, public photo library — the fallback when the search engines don't answer this server
    if (!out.length) {
      try {
        const plain = String(b.plain || q).replace(/\b(product photo|white background|product)\b/gi, ' ').replace(/\s+/g, ' ').trim();
        const u = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=24&gsrsearch=' + encodeURIComponent(plain + ' filetype:bitmap') + '&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=800';
        const j = await (await fetch(u, { headers: { 'User-Agent': 'ValuDash/0.1 (home dashboard; device pictures)', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) })).json();
        Object.values((j.query && j.query.pages) || {}).sort((x, y) => (x.index || 0) - (y.index || 0)).forEach((pg) => {
          const ii = (pg.imageinfo || [])[0]; if (!ii || !/^image\/(jpeg|png|webp)$/.test(ii.mime || '') || (ii.width || 0) < 300) return;
          out.push({ url: ii.thumburl || ii.url, thumb: ii.thumburl || ii.url, title: String(pg.title || '').replace(/^File:/, ''), from: 'Wikimedia Commons' });
        });
      } catch (e) { why.push('Wikimedia: ' + e.message); }
    }
    if (!out.length) { console.log('[photos] nothing for "' + q + '" — ' + (why.join('; ') || 'no results')); throw new Error('No pictures found' + (why.length ? ' (' + why.join('; ') + ')' : '') + ' — try different words'); }
    // strict match on the picture's TITLE (never its web address): every "must" word, and one of the "any" words
    const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    const must = (Array.isArray(b.must) ? b.must : []).map(norm).map((x) => x.trim()).filter((x) => x.length > 1).slice(0, 4);
    const any = (Array.isArray(b.any) ? b.any : []).map(norm).map((x) => x.trim()).filter(Boolean).slice(0, 8);
    let res = out;
    if (!onlyCommons && (must.length || any.length)) {
      res = out.filter((r) => { const t = ' ' + norm(r.title) + ' ', tc = t.replace(/ /g, ''); return r.title && must.every((w) => t.includes(w) || tc.includes(w.replace(/ /g, ''))) && (!any.length || any.some((w) => t.includes(w))) && !/\b(pack|bundle|logo|emblem|box of|set of)\b/.test(t); });
      if (!res.length) throw new Error('No picture titled ' + must.concat(any.slice(0, 1)).join(' '));
    }
    return { results: res };
  },
  'POST /api/fetch-image': async (b) => {
    const u = String(b.url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('Paste an address starting with http');
    const r = await fetch(u, { headers: { 'User-Agent': /wikimedia\.org/i.test(u) ? 'ValuDash/0.1 (home dashboard; device pictures)' : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8' }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error('That address answered ' + r.status);
    const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^image\/(png|jpe?g|webp|gif|avif)$/.test(ct)) throw new Error('That address is not a picture — right-click the image and copy the image address');
    const ab = Buffer.from(await r.arrayBuffer());
    if (ab.length > 8e6) throw new Error('Picture is too large');
    return { data: 'data:' + ct + ';base64,' + ab.toString('base64') };
  },
  'POST /api/connect': async (b, ctx) => { alexa.connect(); return { loginUrl: pubOrigin(ctx.req) + '/amazon-signin/' }; },
  'GET /api/setup/suggest': async () => ({ groups: await alexa.groups().catch(() => []) }),
  'POST /api/disconnect': async () => { alexa.disconnect(); return { ok: true }; },
  // ---------- Ring + cameras ----------
  'POST /api/ring/signin': async (b) => {
    const email = String(b.email || '').trim(), pw = String(b.password || '');
    if (!email || !pw) throw new Error('Enter your Ring email and password');
    const r = await ring.signIn(email, pw);
    if (r.ok) cams.reload();
    return r;
  },
  'POST /api/ring/verify': async (b) => { const r = await ring.verify(b.code); cams.reload(); return r; },
  'POST /api/ring/signout': async (b) => { ring.disconnect(b && b.account ? String(b.account) : null); cams.reload(); return { ok: true, accounts: ring.accountsInfo() }; },
  // Which cameras of one Ring account to watch: { account, pick: 'all' | [ringId, …] }
  'POST /api/ring/pick': async (b) => { const r = ring.setPick(String(b.account || ''), b.pick); cams.reload(); push(); return r; },
  'GET /api/ring/accounts': async () => ({ accounts: ring.accountsInfo() }),
  'GET /api/cameras/archive': async () => ({ list: cams.archiveList(), ringSignedIn: ring.status.mode === 'live' }),
  'POST /api/cameras/archive': async (b) => cams.archiveSet(b.name, String(b.action || 'keep'), b.days),
  'GET /api/cameras': async () => ({ cameras: cameras(), removed: cams.removedList(), doorbells: onvifEv.info(), hookUrl: (() => { if (!store.config.hookKey) store.saveConfig({ hookKey: require('crypto').randomBytes(12).toString('hex') }); return `http://${IP}:${PORT}/api/reolink/hook?key=${store.config.hookKey}`; })(), status: cams.status(), drives: cams.drives(), ring: ring.status, ringAccounts: ring.accountsInfo(), wyze: cams.wyzeAccounts(), ai: ai.info() }),
  'GET /api/brands': async () => brands.status(),
  'POST /api/brands/link': async (b) => { const r = await brands.link(String(b.brand), b, shown().visible.concat(shown().hidden)); push(); return r; },
  'POST /api/brands/unlink': async (b) => { brands.unlink(String(b.brand)); push(); return { ok: true }; },
  'POST /api/brands/blink': async (b) => brands.blink(String(b.brand), String(b.ext)),
  'POST /api/brands/power': async (b) => brands.power(String(b.brand), String(b.ext), !!b.on),
  'POST /api/brands/match': async (b) => { const r = brands.match(String(b.brand), String(b.ext), b.id ? String(b.id) : null); push(); return r; },
  'POST /api/brands/alone': async (b) => { brands.setAlone(String(b.brand), String(b.ext), !!b.on); push(); return brands.status(); },
  'POST /api/brands/sync': async (b) => { const r = await brands.sync(String(b.brand), shown().visible.concat(shown().hidden)); push(); return r; },
  'POST /api/lifx/effect': async (b) => { await brands.lifxEffect(String(b.id), String(b.fx), b.color); return { ok: true }; },
  'GET /api/lifx/scenes': async () => ({ scenes: await brands.lifxScenes() }),
  'POST /api/lifx/scene': async (b) => { await brands.lifxScene(String(b.id)); return { ok: true }; },
  'GET /api/govee/account': async () => ({ hasKey: !!govee.key(), list: govee.cloudList || null, matched: Object.keys(store.config.goveeCloud || {}).length }),
  'POST /api/govee/account': async (b) => { const r = await govee.cloudSetKey(b.key, shown().visible.concat(shown().hidden)); push(); return r; },
  // Trace: everything the hub knows about one device and where each piece comes from.
  'POST /api/device/trace': async (b, ctx) => {
    const id = String(b.id || ''); if (!mayDevice(ctx, id)) throw new Error('That device isn’t shared with you');
    const all = shown().visible.concat(shown().hidden), d = all.find((x) => x.id === id) || null, out = { id, shownAs: d && { name: d.name, type: d.type, kind: d.kind, room: d.room, on: d.on, level: d.level, online: d.online, maker: d.maker, model: d.model, about: d.about } };
    const ap = (alexa.appliances || []).find((a) => a.id === id);
    if (ap) { const st = (alexa.states || {})[ap.entityId] || {}, h = alexa.held && alexa.held.get(ap.entityId);
      out.amazon = { nameInAlexa: ap.name, type: ap.type, kind: ap.kind, maker: ap.maker, model: ap.model, description: ap.about, reachable: ap.reach, colour: ap.rgb, applianceId: ap.raw, lastState: { on: st.on, level: st.level }, heldByHub: h ? { patch: h.patch, forSeconds: Math.round((h.until - Date.now()) / 1000) } : null };
      try { const fr = await alexa.refreshOne(id); out.amazon.freshCheck = fr; } catch (e) { out.amazon.freshCheck = 'failed: ' + e.message; } }
    else out.amazon = 'not an Alexa smart-home device';
    const sameName = (alexa.appliances || []).filter((a) => a.id !== id && d && String(a.name).toLowerCase().trim() === String(d.alexaName || d.name).toLowerCase().trim()).map((a) => ({ id: a.id, type: a.type, maker: a.maker, description: a.about }));
    if (sameName.length) out.otherDevicesWithSameName = sameName;
    const gl = govee.dev(id); out.goveeWifi = gl ? { ip: gl.ip, sku: gl.sku, state: gl.state || null, secondsSinceAnswer: gl.stateAt ? Math.round((Date.now() - gl.stateAt) / 1000) : null } : 'not matched';
    const gc = (store.config.goveeCloud || {})[id];
    if (gc) { out.goveeAccount = { sku: gc.sku, device: gc.device, name: gc.name }; try { out.goveeAccount.stateNow = await govee.cloudState(id); } catch (e) { out.goveeAccount.stateNow = 'failed: ' + e.message; } }
    else out.goveeAccount = govee.key() ? 'your Govee account has no device with this name' : 'no Govee API key saved';
    try { out.otherBrand = brands.owner(id) || 'none'; } catch (e) { out.otherBrand = 'none'; }
    return out;
  },
  // "What is it really doing right now?" — ask the most direct source there is for this one device.
  'POST /api/device/refresh': async (b, ctx) => {
    const id = String(b.id || ''); if (!mayDevice(ctx, id)) throw new Error('That device isn’t shared with you');
    if (govee.handles(id)) { const d = govee.dev(id); govee.send(d.ip, 4003, { cmd: 'devStatus', data: {} }); await new Promise((r) => setTimeout(r, 700)); return { source: 'Govee, straight from the light on your Wi-Fi', on: d.state ? d.state.on : null, level: d.state ? d.state.level : null, at: d.stateAt || null }; }
    if (govee.cloudHas(id)) { const st = await govee.cloudState(id); if (st && st.on !== undefined) { const p = { on: st.on }; if (st.level != null) p.level = st.level; alexa.setState(id, p, 60000); push(); } return { source: 'Your Govee account', on: st ? st.on : null, level: st ? st.level : null, online: st ? st.online : null, at: Date.now() }; }
    if (id.startsWith('sh:')) { const r = await alexa.refreshOne(id); push(); return Object.assign({ source: r && r.fresh ? 'Amazon (asked just now)' : 'Amazon (its last known reading — the maker’s cloud didn’t answer a fresh check)', at: Date.now() }, r || {}); }
    return { source: 'This hub', at: Date.now() };
  },
  'POST /api/govee/scenes': async (b, ctx) => { if (!mayDevice(ctx, b.id)) throw new Error('That device isn’t shared with you'); return govee.cloudScenes(String(b.id || '')); },
  'POST /api/govee/scene': async (b, ctx) => { if (!mayDevice(ctx, b.id)) throw new Error('That device isn’t shared with you'); await govee.cloudScene(String(b.id || ''), b.value, !!b.diy); alexa.setState(String(b.id), { on: true }, 45000); push(); return { ok: true }; },
  'POST /api/govee/account/sync': async () => { const r = await govee.cloudSync(shown().visible.concat(shown().hidden)); push(); return r; },
  'GET /api/govee': async () => { govee.scan(); await new Promise((r) => setTimeout(r, 1500)); return { lights: govee.list() }; },
  'POST /api/govee/map': async (b) => { govee.setMap(String(b.mac), b.id ? String(b.id) : ''); return { lights: govee.list() }; },
  'POST /api/govee/blink': async (b) => { govee.blink(String(b.mac)); return { ok: true }; },
  'POST /api/cameras/add': async (b) => {   // name + address, and optionally its room and how it records, all in one go
    const r = cams.add(b, true);
    if ('record' in b || 'detect' in b) cams.setCamera(r.id, { record: !!b.record, detect: b.detect !== false && !!b.record });
    cams.hotUpdate(r.id).catch(() => cams.reload());   // 0.7.244: only the new camera, no full engine restart
    const room = String(b.room || '');
    if (room && (store.layout.rooms || []).some((x) => x.id === room)) { const pl = store.layout.placements = store.layout.placements || {}; pl[r.id] = Object.assign({}, pl[r.id], { room }); store.saveLayout(store.layout); }
    push(); return r;
  },
  'POST /api/cameras/addmany': async (b) => {   // several at once, each with the room and recording chosen (0.7.121)
    const r = cams.addMany(b.cameras, true);
    (r.ids || []).forEach((id) => { if ('record' in b || 'detect' in b) cams.setCamera(id, { record: !!b.record, detect: b.detect !== false && !!b.record }); });
    const room = String(b.room || '');
    if (room && (r.ids || []).length && (store.layout.rooms || []).some((x) => x.id === room)) { const pl = store.layout.placements = store.layout.placements || {}; r.ids.forEach((id) => { pl[id] = Object.assign({}, pl[id], { room }); }); store.saveLayout(store.layout); }
    cams.reload(); push(); return { added: r.added };
  },
  'POST /api/cameras/wyze/signin': async (b) => cams.wyzeSignIn(b),
  'POST /api/cameras/wyze/list': async (b) => ({ email: String(b.email || ''), cameras: await cams.wyzeList(String(b.email || '')) }),
  'POST /api/cameras/wyze/signout': async (b) => cams.wyzeSignOut(String(b.email || '')),
  'POST /api/cameras/tuya/list': async (b) => ({ cameras: await cams.tuyaList(b) }),
  'GET /api/cameras/find': async () => ({ cameras: await cams.onvifFind() }),
  'POST /api/cameras/onvif': async (b) => ({ cameras: await cams.onvifStreams(b) }),
  'POST /api/cameras/ringfast': async (b) => cams.ringFastSignIn(b),
  'POST /api/cameras/ringfast/off': async () => cams.ringFastOff(),
  'POST /api/cameras/remove': async (b, ctx) => {
    const id = String(b.id || ''); let wiped = false;
    if (b.wipe) { if (ctx && ctx.sess && !can(ctx.sess, 'deleteFootage')) throw new Error('You can’t delete recordings — remove it and keep them, or ask someone who can'); try { cams.wipe(id); ai.forget(id); wiped = true; } catch (e) { /* no drive */ } }
    cams.remove(id); push(); return { ok: true, wiped };
  },
  'POST /api/cameras/restore': async (b) => { cams.restore(String(b.id || '')); push(); return { ok: true }; },
  'POST /api/cameras/settings': async (b) => { cams.setCamera(String(b.id), b); return { ok: true }; },
  'POST /api/cameras/conn': async (b) => cams.connInfo(String(b.id || '')),
  'POST /api/cameras/setconn': async (b) => { const r = cams.setConn(String(b.id || ''), b); setTimeout(() => onvifEv.sync(), 2000); push(); if (r.same) return r; return Object.assign(r, await cams.connTest(String(b.id))); },
  'POST /api/cameras/rename': async (b) => {
    // the camera may be shown under Alexa's id for it (same Ring camera): find the hub's own camera by id, id ending or name
    let cid = String(b.id); const all = cams.all();
    if (!all.some((c) => c.id === cid)) { const d = shown().visible.concat(shown().hidden).find((x) => x.id === cid), tail = cid.split(/[_:-]/).pop(); const m = all.find((c) => String(c.id).split(/[_:-]/).pop() === tail) || (d && all.find((c) => c.name === d.name)); if (m) cid = m.id; }
    if (!all.some((c) => c.id === cid)) return routes['POST /api/device/look']({ id: String(b.id), label: String(b.name || '').trim().slice(0, 40) });   // a camera only Alexa knows: its name on the button
    const r = await cams.rename(cid, b.name); const pl = store.layout.placements || {}; [String(b.id), cid].forEach((k) => { if (pl[k] && pl[k].label) { delete pl[k].label; store.saveLayout(store.layout); } }); push(); return r; },
  'POST /api/cameras/live': async (b) => cams.keepAlive(String(b.id), 90),
  'POST /api/cameras/light': async (b) => { await ring.setLight(String(b.id), b.on); return { ok: true }; },
  'POST /api/cameras/siren': async (b) => { await ring.setSiren(String(b.id), b.on); return { ok: true }; },
  'GET /api/drives': async () => ({ drives: cams.drives(), recording: cams.status().recording }),
  'POST /api/recording': async (b) => ({ recording: cams.setRecording(b) }),
  // Cloud copies of recordings (OneDrive, iCloud Drive, Google Drive, Dropbox, Box)
  'GET /api/cloud': async () => cloud.status(),
  'GET /api/cloud/plans': async () => cloud.plans(),
  'POST /api/cloud/speedtest': async () => cloud.speedTest(),
  'POST /api/cloud/auth/start': async (b) => cloud.authStart(String(b.kind || ''), String(b.back || ''), b.opts || {}),
  'POST /api/cloud/auth/finish': async (b) => ({ target: await cloud.authFinish(String(b.authId || ''), String(b.url || ''), b.opts || {}) }),
  'POST /api/cloud/icloud/start': async (b) => cloud.icloudStart(String(b.appleId || '').trim(), String(b.password || ''), b.opts || {}),
  'POST /api/cloud/icloud/code': async (b) => ({ target: await cloud.icloudCode(String(b.id || ''), String(b.state || ''), String(b.code || '')) }),
  'POST /api/cloud/icloud/renew': async (b) => cloud.icloudRenew(String(b.id || ''), b.password ? String(b.password) : ''),
  'POST /api/cloud/target': async (b) => ({ target: cloud.setTarget(String(b.id || ''), b.patch || {}) }),
  'POST /api/cloud/remove': async (b) => { await cloud.remove(String(b.id || ''), !!b.wipe); return { ok: true }; },
  'POST /api/cloud/test': async (b) => cloud.test(String(b.id || '')),
  'POST /api/cloud/folders': async (b) => cloud.folders(String(b.id || ''), String(b.path || '')),
  'POST /api/cloud/mkdir': async (b) => cloud.mkdir(String(b.id || ''), String(b.path || '')),
  'POST /api/recordings/days': async (b) => ({ days: cams.days(String(b.id)) }),
  // 0.7.176: protected footage (never deleted automatically) and the recording index
  'POST /api/recordings/protected': async () => ({ list: cams.protectList() }),
  'POST /api/recordings/protect': async (b) => { const r = { list: cams.protectAdd(String(b.id || ''), +b.start, +b.end, b.note) }; push(); return r; },
  'POST /api/recordings/unprotect': async (b) => { const r = { list: cams.protectRemove(+b.pid) }; push(); return r; },
  'GET /api/update': async () => Object.assign(updates.status(), { failed: updates.failed() }),
  'POST /api/update/check': async () => Object.assign(await updates.check(), { failed: updates.failed() }),
  'POST /api/update/install': async () => updates.install(),
  'POST /api/recordings/reindex': async () => ({ files: cams.reindex(), index: cams.idx.info() }),
  'POST /api/recordings/list': async (b) => ({ items: cams.recordings(String(b.id), String(b.day)) }),
  'POST /api/recordings/offset': async (b) => cams.playOffset(String(b.id), String(b.file || '')),
  'POST /api/recordings/prepare': async (b) => cams.prepare(String(b.id), String(b.file || ''), !!b.fix),
  'POST /api/recordings/probe': async (b) => cams.probe(String(b.id), String(b.file || '')),
  'POST /api/recordings/export': async (b) => cams.exportRange(String(b.id), b.start, b.end, { stamp: !!b.stamp }),
  'POST /api/recordings/exportset': async (b) => cams.exportSet(Array.isArray(b.parts) ? b.parts.map((x) => ({ id: String(x.id || ''), start: +x.start, end: +x.end, note: String(x.note || '').slice(0, 80) })) : [], { stamp: !!b.stamp, join: ['one', 'grid', 'clips'].indexOf(b.join) >= 0 ? b.join : 'clips' }),
  'POST /api/clips/start': async (b) => cams.clipStart(String(b.id)),
  'POST /api/clips/stop': async (b) => cams.clipStop(String(b.clipId))
};

// 0.7.254: says in the log when the hub itself is slow — a request that took over 0.7 s to answer ("[slow]"), or the hub
// being unable to do anything for over 0.4 s ("[lag]") — so a slow screen can be told apart from a slow hub.
(function () { let last = Date.now(), n = 0; setInterval(() => { const d = Date.now() - last - 200; last = Date.now(); if (d > 400 && n++ < 500) console.log('[lag] hub was busy for', d, 'ms'); }, 200).unref(); setInterval(() => { n = 0; }, 600e3).unref(); })();
const server = http.createServer(async (req, res) => {
  { const t0s = Date.now(), u0 = String(req.url || '').split('?')[0]; if (!/^\/(cam\/|api\/events)/.test(u0)) res.on('finish', () => { const d = Date.now() - t0s; if (d > 700) console.log('[slow]', req.method, u0.slice(0, 60), d + ' ms', res.statusCode); }); }
  const url = new URL(req.url, 'http://x');
  const ip = clientIp(req);
  // LAN only unless Internet access is switched on in Settings
  if (!isHome(ip) && !store.config.internet) {
    if (url.pathname.startsWith('/api/')) return send(res, 403, { error: 'Internet access is turned off', code: 'remote-off' });
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="max-width:440px;padding:24px;text-align:center"><h2>Valu Dash: Internet access is off</h2><p>This address works once you turn on <b>Remote access</b>. On your home Wi-Fi, open Valu Dash at its home address (for example http://' + IP + ':' + PORT + '), go to <b>Settings → People &amp; security</b> and switch Remote access on.</p></div></body>');
  }
  let sess = getSession(req);
  if (sess && sess.demo) {   // the App Review demo account never reaches the real house
    if (await demohub.serve(req, res, url, sess, send, body) !== false) return;
    sess = null;
  }
  if (url.pathname === '/amazon-signin' || url.pathname.startsWith('/amazon-signin/')) return amazonSignin(req, res, url, sess);
  // Google Calendar sign-in comes back here on its own (when the hub has an https address)
  if (url.pathname === '/api/st/callback') {
    const page = (msg, ok) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:17px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center"><div style="max-width:440px;padding:24px"><h2>' + (ok ? 'Samsung SmartThings connected' : 'Couldn’t connect Samsung') + '</h2><p>' + msg + '</p><p><a style="color:#8cf" href="/">Back to Valu Dash</a></p></div>' + (ok ? '<script>setTimeout(function(){if(window.opener){window.close()}else{location.href="/"}},1500)</script>' : '')); };
    const st = (store.config.smartthings || {}).state;
    if (url.searchParams.get('error')) return page('Samsung said: ' + String(url.searchParams.get('error')).replace(/[<>&"]/g, ''), false);
    if (!st || url.searchParams.get('state') !== st) return page('That sign-in link is old — press Sign in with Samsung again.', false);
    try { await smartthings.finish(url.searchParams.get('code') || ''); push(); return page('Your Samsung appliances are on the way to your dashboard.', true); }
    catch (e) { return page(String(e.message).replace(/[<>&"]/g, ''), false); }
  }
  if (url.pathname === '/api/reolink/hook' && req.method === 'POST') {   // 0.7.216: Reolink webhook (backup for doorbell presses)
    const key = store.config.hookKey; if (!key || url.searchParams.get('key') !== key) return send(res, 403, { error: 'Wrong key' });
    let raw = ''; req.on('data', (d) => { raw += d; if (raw.length > 65536) req.destroy(); });
    req.on('end', () => { let b = {}; try { b = JSON.parse(raw || '{}'); } catch (e) { b = {}; } try { return send(res, 200, onvifEv.webhook(b, req.socket.remoteAddress)); } catch (e) { return send(res, 500, { error: e.message }); } });
    return;
  }
  if (url.pathname === '/api/gcal/callback') {
    const page = (msg, ok) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:17px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><h2>' + (ok ? 'Google Calendar connected' : 'Couldn’t connect') + '</h2><p>' + msg + '</p><p><a style="color:#8ab4ff" href="/#/settings">Back to Valu Dash</a></p></div>' + (ok ? '<script>setTimeout(function(){try{window.close()}catch(e){}location.href="/#/settings"},1500)</script>' : '')); };
    const st = (store.config.google || {}).state;
    if (cloud.isDriveState(url.searchParams.get('state'))) {   // Google Drive for camera copies, using the same Google sign-in
      const dpage = (msg, ok) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:17px -apple-system,Segoe UI,sans-serif;background:#0f1218;color:#eef;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><h2>' + (ok ? 'Google Drive is connected' : 'Google Drive didn’t connect') + '</h2><p>' + msg + '</p></div></body>'); };
      if (url.searchParams.get('error')) { cloud.driveAuth = null; return dpage('Google said: ' + String(url.searchParams.get('error')).replace(/[<>&"]/g, ''), false); }
      try { await cloud.driveFinish(url.searchParams.get('code') || ''); push(); return dpage('Camera copies will start going to your Drive. You can close this tab.', true); }
      catch (e) { return dpage(String(e.message).replace(/[<>&"]/g, ''), false); }
    }
    if (url.searchParams.get('error')) return page('Google said: ' + String(url.searchParams.get('error')).replace(/[<>&"]/g, ''), false);
    if (!st || url.searchParams.get('state') !== st) return page('That sign-in link is old — press Sign in with Google again.', false);
    try { await gcal.finish(url.searchParams.get('code') || ''); push(); return page('You can close this tab.', true); }
    catch (e) { return page(String(e.message).replace(/[<>&"]/g, ''), false); }
  }
  // The Valu Dash helper on a Mac/PC: its own token instead of a sign-in
  if (url.pathname === '/api/agent/poll' && req.method === 'GET') {
    computers.agentPoll(url.searchParams.get('t'), { os: url.searchParams.get('os'), name: url.searchParams.get('name'), probe: url.searchParams.get('probe') === '1', ip: clientIp(req), v: url.searchParams.get('v') || '0', full: url.searchParams.get('full') })
      .then((cmd) => { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(cmd || ''); }, () => send(res, 404, { error: 'Not found' }));
    return;
  }
  if ((url.pathname === '/api/agent/install.sh' || url.pathname === '/api/agent/install.ps1') && req.method === 'GET') {
    try {
      const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0], fwdHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim(),
        given = String(url.searchParams.get('hub') || ''), hub = /^https?:\/\/[\w.-]+(:\d+)?$/i.test(given) ? given : proto + '://' + fwdHost;   // the address the computer used to open Valu Dash, not the hub's inside one
      const txt = computers.installer(url.searchParams.get('t'), url.pathname.endsWith('.ps1') ? 'windows' : 'mac', hub);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(txt);
    } catch (e) { return send(res, 404, { error: 'Not found' }); }
  }
  // Double-click installers: a .command for the Mac, a .cmd for Windows — each runs the same helper setup as the one-liners
  if ((url.pathname === '/api/agent/Install Valu Dash Helper.command' || url.pathname === '/api/agent/Install-Valu-Dash-Helper.cmd' || url.pathname === '/api/agent/helper.command' || url.pathname === '/api/agent/helper.cmd') && req.method === 'GET') {
    try {
      const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0], fwdHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim(),
        given = String(url.searchParams.get('hub') || ''), hub = /^https?:\/\/[\w.-]+(:\d+)?$/i.test(given) ? given : proto + '://' + fwdHost;   // the address the computer used to open Valu Dash, not the hub's inside one
      const win = url.pathname.endsWith('.cmd'), t = url.searchParams.get('t');
      computers.installer(t, win ? 'windows' : 'mac', hub);   // checks the token
      let txt, name;
      if (win) {
        const ps = 'irm \'' + hub + '/api/agent/install.ps1?t=' + encodeURIComponent(t) + '&hub=' + encodeURIComponent(hub) + '\' | iex';
        txt = '@echo off\r\necho Installing the Valu Dash helper...\r\npowershell -NoProfile -ExecutionPolicy Bypass -Command "' + ps.replace(/"/g, '\\"') + '"\r\necho.\r\necho Done. You can close this window.\r\npause\r\n';
        name = 'Install-Valu-Dash-Helper.cmd';
      } else {
        txt = '#!/bin/bash\necho "Installing the Valu Dash helper..."\ncurl -fsSL "' + hub + '/api/agent/install.sh?t=' + encodeURIComponent(t) + '&hub=' + encodeURIComponent(hub) + '" | bash\necho\necho "Done. You can close this window."\n';
        name = 'Install Valu Dash Helper.command';
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store' }); return res.end(txt);
    } catch (e) { return send(res, 404, { error: 'Not found' }); }
  }
  // Voice speakers (ESP32): Authorization: Bearer <speaker token>. LAN only like the rest.
  if (url.pathname === '/api/sat/pair/hello' || url.pathname === '/api/sat/pair/poll') {
    if (!isHome(clientIp(req))) return send(res, 403, { error: 'Home network only' });
    const mac = String(url.searchParams.get('mac') || '').toLowerCase().replace(/[^0-9a-f:]/g, '').slice(0, 17), code = String(url.searchParams.get('code') || '').replace(/\D/g, '').slice(0, 6);
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || code.length !== 6) return send(res, 400, { error: 'mac and a 6-digit code please' });
    let P = SAT_PEND.get(mac);
    if (url.pathname.endsWith('/hello')) { if (!P || P.code !== code) P = { mac, code }; Object.assign(P, { fw: String(req.headers['x-fw'] || '').slice(0, 40) || null, ip: clientIp(req), seen: Date.now() }); SAT_PEND.set(mac, P); return send(res, 200, { ok: true, waiting: !P.got }); }
    if (!P || P.code !== code) return send(res, 404, { error: 'Say hello first' });
    P.seen = Date.now(); if (!P.got) return send(res, 200, { waiting: true });
    const key = P.got.token; SAT_PEND.delete(mac); return send(res, 200, { key });   // handed over once
  }
  if (url.pathname.startsWith('/api/sat/')) {
    const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('t'), sat = satByToken(tok);
    if (!sat) return send(res, 401, { error: 'Unknown speaker — add it in Settings → AI · Voice speakers' });
    const touch = (extra) => { const wk = String(req.headers['x-wakes'] || '').split(',').map((w) => w.trim()).filter(Boolean).slice(0, 20), hv = req.headers['x-volume'], hm = req.headers['x-muted'];
      satSave(sats().map((x) => { if (x.id !== sat.id) return x; const y = Object.assign({}, x, { seen: Date.now(), ip: clientIp(req), fw: String(req.headers['x-fw'] || x.fw || '').slice(0, 40) || null }, wk.length ? { wakes: wk } : {}, extra || {});
        if (hv != null && hv !== '' && !isNaN(+hv)) y.settings = Object.assign({}, satSettings(y), { volume: Math.max(0, Math.min(100, Math.round(+hv))) });   // the K1/K3 buttons on the speaker
        if (hm != null) y.muted = /^(1|true|yes)$/i.test(String(hm));
        return y; })); };
    try {
      if (key0(req, url) === 'GET /api/sat/wait') {   // held open until there is something to play (≤ 25 s)
        const now = satTake(sat.id); if (now) return send(res, 200, { play: now });
        let done = false; const fin = () => { if (done) return; done = true; clearTimeout(tm); const L = (SAT_W.get(sat.id) || []).filter((f) => f !== fin); if (L.length) SAT_W.set(sat.id, L); else SAT_W.delete(sat.id); const pl = satTake(sat.id); if (!res.writableEnded) send(res, 200, pl ? { play: pl } : {}); };
        const tm = setTimeout(fin, 25e3); SAT_W.set(sat.id, (SAT_W.get(sat.id) || []).concat([fin])); req.on('close', () => { if (!res.writableEnded) { done = true; clearTimeout(tm); const L = (SAT_W.get(sat.id) || []).filter((f) => f !== fin); if (L.length) SAT_W.set(sat.id, L); else SAT_W.delete(sat.id); } });
        return;
      }
      // 0.7.169: answer with the record as saved by touch() — before, the reply carried the volume from before the speaker's
      // K1/K3 press, the speaker took that as a change made here, and the volume went back and forth
      if (key0(req, url) === 'GET /api/sat/hello') { touch(); const sNow = sats().find((x) => x.id === sat.id) || sat; const r = (store.layout.rooms || []).find((x) => x.id === sNow.room); const pl = satTake(sat.id); return send(res, 200, { ok: true, name: sNow.name, room: r ? r.name : null, user: sNow.user, home: store.config.homeName || 'Valu Dash', play: pl || undefined, settings: satSettings(sNow) }); }
      if (key0(req, url) === 'POST /api/sat/turn') {
        const audio = await rawBody(req, 4e6); if (audio.length < 1000) return send(res, 400, { error: 'No audio' });
        const ctx = { sess: { user: sat.user, sat: sat.id }, user: { name: sat.user }, req };
        const r = await voice.turn({ audio: audio.toString('base64'), mime: String(req.headers['content-type'] || 'audio/wav'), fmt: 'wav', quick: true, voice: satEff(sat).voice || undefined, mix: satEff(sat).mix }, ctx);
        touch({ said: { t: Date.now(), heard: String(r.heard || '').slice(0, 120), reply: String(r.reply || '').slice(0, 160), ms: r.ms || null } });
        const sNow = sats().find((y) => y.id === sat.id);   // 0.7.163: settings changed by what was said ("volume 30") take effect at once
        return send(res, 200, Object.assign(satOut(r), { settings: satSettings(sNow || sat) }));
      }
      if (key0(req, url) === 'POST /api/sat/say') {   // text in, speech out — for testing a speaker without talking
        const b = await body(req, 1e5); const r = await voice.turn({ text: String(b.text || '').slice(0, 300), fmt: 'wav', quick: true, voice: satEff(sat).voice || undefined, mix: satEff(sat).mix }, { sess: { user: sat.user, sat: sat.id }, user: { name: sat.user }, req });
        return send(res, 200, satOut(r));
      }
      if (key0(req, url) === 'GET /api/sat/firmware') { try { const m = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'firmware', 'voice-speaker', 'manifest.json'), 'utf8')), part = ((m.builds || [])[0] || {}).parts || []; const app = part.find((x) => /app|valu/i.test(x.path)) || part[part.length - 1]; return send(res, 200, { version: m.version || null, url: app ? '/firmware/voice-speaker/' + String(app.path).replace(/^.*\//, '') : null }); } catch (e) { return send(res, 200, { version: null, url: null }); } }
      if (key0(req, url) === 'GET /api/sat/clip') { const buf = voice.clip(url.searchParams.get('id')); if (!buf) return send(res, 404, { error: 'Gone' }); res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': buf.length, 'Cache-Control': 'no-store' }); return res.end(buf); }
      return send(res, 404, { error: 'Not found' });
    } catch (e) { console.log('[sat]', sat.name, e.message); if (/turn$|say$/.test(url.pathname)) return send(res, 200, { heard: '', reply: /speech-to-text/i.test(e.message) ? 'My hearing is not working right now.' : 'Something went wrong on the hub.', display: { tile: 'say', title: 'Hub problem', value: ascii(e.message).slice(0, 90) }, audio: null }); return send(res, 500, { error: e.message }); }
  }
  if (url.pathname === '/api/notify/pic' && req.method === 'GET') {
    const id = String(url.searchParams.get('id') || '');
    if (!notify.picOk(id, url.searchParams.get('k'))) return send(res, 404, { error: 'Not found' });
    try { return ai.pic(id, res); } catch (e) { return send(res, 404, { error: e.message }); }
  }
  const isApi = url.pathname.startsWith('/api/') || url.pathname.startsWith('/img/');
  const key = req.method + ' ' + url.pathname;
  if (key === 'GET /api/health') res.setHeader('Access-Control-Allow-Origin', '*');   // lets your other homes' screens show this home's name
  if (isApi && !sess && !PUBLIC_ROUTES.has(key)) return send(res, 401, { error: 'Sign in required' });
  // Cross-site request guard: changes must come from this hub's own page (or an app that sends the Valu header)
  if (req.method === 'POST' && isApi) {
    const o = req.headers.origin || '', ok = !o || o === 'null' || req.headers['x-valu-token'] === '1' || (() => { try { const h = new URL(o).host; return h === req.headers.host || h === req.headers['x-forwarded-host']; } catch (e) { return false; } })();
    if (!ok || !/application\/json/i.test(req.headers['content-type'] || '')) return send(res, 403, { error: 'Request blocked' });
  }
  if (sess && expired(userOf(sess))) return send(res, 403, { error: 'Your guest access has ended — ask the owner' });
  if (sess && !isHome(ip) && !can(sess, 'remote')) return send(res, 403, { error: 'This account can only be used at home' });
  const need = url.pathname.startsWith('/cam/') ? NEED.CAM : NEED[key];
  if (sess && need && !can(sess, need)) return send(res, 403, { error: 'Your account doesn’t have permission for that — ask the owner' });
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    res.vdUser = sess && sess.user;
    res.vdClient = sess && sess.client;
    res.write('data: ' + JSON.stringify(scopeState(state(), userOf(sess))) + '\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  if (sess && isHome(ip)) cams.setHost(hostOf(req));
  if (key === 'GET /api/health/pic' && sess) {
    const id = String(url.searchParams.get('id') || '');
    if (!health.canSeePic(sess.user, id)) return send(res, 404, { error: 'Not found' });
    return fs.readFile(path.join(DATA, 'health-pics', id + '.jpg'), (err, buf) => { if (err) return send(res, 404, { error: 'Gone' }); res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }); res.end(buf); });
  }
  if (key === 'GET /api/events/pic') {
    try { return ai.pic(String(url.searchParams.get('id') || ''), res); } catch (e) { return send(res, 404, { error: e.message }); }
  }
  // Aerial photo tiles for the house picture (Esri World Imagery, USGS as a fallback), cached on disk.
  if (key === 'GET /api/aerial' && sess) {
    const z = +url.searchParams.get('z'), x = +url.searchParams.get('x'), y = +url.searchParams.get('y');
    if (!(z >= 10 && z <= 20) || !Number.isInteger(x) || !Number.isInteger(y)) return send(res, 400, { error: 'bad tile' });
    const dir = path.join(DATA, 'aerial'), f = path.join(dir, z + '-' + x + '-' + y + '.jpg');
    try {
      if (!fs.existsSync(f)) {
        fs.mkdirSync(dir, { recursive: true });
        let r = await fetch('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) r = await fetch('https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/' + z + '/' + y + '/' + x, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error('no tile');
        fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=2592000' }); return res.end(fs.readFileSync(f));
    } catch (e) { return send(res, 404, { error: e.message }); }
  }
  // A 3D scan of the house (from Polycam, 3D Scanner App, RoomPlan…): upload once, shown in the 3D House view.
  if (url.pathname === '/api/house/model' && sess) {
    const dir = path.join(DATA, 'house'); fs.mkdirSync(dir, { recursive: true });
    const cur = (fs.readdirSync(dir).find((f) => /^model\.(glb|gltf|obj|usdz|ply)$/.test(f)) || '');
    if (req.method === 'GET') { if (!cur) return send(res, 404, { error: 'No 3D scan yet' }); res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-cache' }); return fs.createReadStream(path.join(dir, cur)).pipe(res); }
    if (!can(sess, 'manage')) return send(res, 403, { error: 'Your account doesn’t have permission for that — ask the owner' });
    if (req.headers['x-valu'] !== '1') return send(res, 403, { error: 'Request blocked' });   // custom header = only this hub's own page can send it
    if (req.method === 'DELETE') { if (cur) fs.unlinkSync(path.join(dir, cur)); store.saveConfig({ houseModel: null }); push(); return send(res, 200, { ok: true }); }
    if (req.method === 'PUT') {
      const ext = String(url.searchParams.get('ext') || '').toLowerCase(); if (!/^(glb|gltf|obj|usdz|ply)$/.test(ext)) return send(res, 400, { error: 'Use a .glb, .gltf, .obj, .usdz or .ply file' });
      if (cur) fs.unlinkSync(path.join(dir, cur));
      const out = fs.createWriteStream(path.join(dir, 'model.' + ext)); let n = 0, bad = false;
      req.on('data', (c) => { n += c.length; if (n > 400 * 1024 * 1024 && !bad) { bad = true; req.destroy(); } });
      req.pipe(out); out.on('finish', () => { if (bad) return send(res, 413, { error: 'That file is over 400 MB' }); store.saveConfig({ houseModel: { ext, size: n, at: Date.now(), turn: 0, scale: 1 } }); push(); send(res, 200, { ok: true, ext, size: n }); });
      return;
    }
  }
  if (key === 'GET /api/recordings/frame') {
    if (!sess || !can(sess, 'playback')) return send(res, 403, { error: 'No permission' });
    try { const b = await cams.frameAt(String(url.searchParams.get('id') || ''), url.searchParams.get('t')); res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300' }); return res.end(b); }
    catch (e) { return send(res, 404, { error: e.message }); }
  }
  if (key === 'GET /api/webcam/img') {
    try { const im = await webcamImage(String(url.searchParams.get('id') || '')); res.writeHead(200, { 'Content-Type': im.type, 'Cache-Control': 'no-store' }); return res.end(im.buf); }
    catch (e) { return send(res, 404, { error: e.message }); }
  }
  if (key === 'GET /api/cameras/snapshot') {
    try {
      const snap = await cams.snapshot(String(url.searchParams.get('id') || ''));
      res.writeHead(200, { 'Content-Type': snap.type, 'Cache-Control': 'no-store' }); return res.end(snap.buf);
    } catch (e) { return send(res, 404, { error: e.message }); }
  }
  // 0.7.248: native HLS playback — the original recording repackaged (not re-encoded) as fMP4 HLS, H.265 tagged hvc1 (hlsvod.js).
  // GET /api/recordings/vod?id=&file= prepares it and redirects to its master playlist; the playlist and segments follow.
  if (sess && req.method === 'GET' && (url.pathname === '/api/recordings/vod' || url.pathname.startsWith('/api/recordings/vod/'))) {
    if (!can(sess, 'playback')) return send(res, 403, { error: 'Not allowed' });
    if (url.pathname === '/api/recordings/vod') {
      try {
        const f = cams.safeFile(String(url.searchParams.get('id') || ''), String(url.searchParams.get('file') || ''));
        if (!/\.ts$/i.test(f)) return send(res, 409, { error: 'Not a camera recording' });
        const t0v = Date.now(); const r = await hlsVod.open(f, false); console.log('[vod] open', path.basename(f), (Date.now() - t0v) + ' ms', r.key.slice(0, 6), req.headers.range || '');
        res.writeHead(302, { Location: 'vod/' + r.key + '/master.m3u8', 'Cache-Control': 'no-store', 'X-Vod-Codec': r.info.codec || '', 'X-Vod-Live': r.live ? '1' : '0' });
        return res.end();
      } catch (e) { return send(res, /not found/i.test(e.message) ? 404 : 409, { error: e.message }); }
    }
    const m = /^\/api\/recordings\/vod\/([a-f0-9]{24})\/([A-Za-z0-9.]+)$/.exec(url.pathname);
    if (!m) return send(res, 404, { error: 'Not found' });
    return hlsVod.serve(m[1], m[2], res, req.headers.range);
  }
  if (sess && req.method === 'GET' && (url.pathname === '/api/recordings/play' || url.pathname === '/api/recordings/download' || url.pathname === '/api/recordings/hls' || url.pathname === '/api/recordings/seg')) {
    try {
      const id = String(url.searchParams.get('id') || ''), f = String(url.searchParams.get('file') || '');
      if (!can(sess, 'playback')) return send(res, 403, { error: 'Not allowed' });
      const m3u8 = (t) => { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }); res.end(t); };
      if (url.pathname.endsWith('/seg')) return cams.rawSeg(id, f, res, req.headers.range);
      if (url.pathname.endsWith('/hls')) {   // ?file= one piece, or ?day=YYYY-MM-DD the whole day; 409 when the recordings need converting (use /play)
        if (f) return cams.hlsOk(id, f).then((ok) => ok ? m3u8(cams.hlsOne(id, f)) : send(res, 409, { error: 'This recording needs converting' }), (e) => send(res, 404, { error: e.message }));
        return cams.hlsDay(id, String(url.searchParams.get('day') || '')).then(m3u8, (e) => send(res, 409, { error: e.message }));
      }
      // 0.7.248: Apple screens (native HLS) get the recording as it was recorded, repackaged as fMP4 HLS — H.265 included, no converting
      if (url.pathname.endsWith('play') && url.searchParams.get('hls') === '1' && url.searchParams.get('fix') !== '1' && /\.ts$/i.test(f)) {
        const t0v = Date.now(), ff = cams.safeFile(id, f), r = await hlsVod.open(ff, false)   /* 0.7.253: a piece still being recorded is packaged as it stands now (a finished playlist), not followed — Safari sat on the growing playlist */; console.log('[vod] open', path.basename(ff), (Date.now() - t0v) + ' ms', r.key.slice(0, 6), req.headers.range || '');
        res.writeHead(302, { Location: 'vod/' + r.key + '/master.m3u8', 'Cache-Control': 'no-store' }); return res.end();
      }
      if (url.pathname.endsWith('play')) return cams.play(id, f, res, +url.searchParams.get('ss') || 0, req.headers.range, url.searchParams.get('fix') === '1').catch((e) => { if (!res.headersSent) send(res, 404, { error: e.message }); });
      return cams.download(id, f, res);
    } catch (e) { return send(res, 404, { error: e.message }); }
  }
  if (sess && req.method === 'GET' && url.pathname === '/api/recordings/setzip') {   // 0.7.204: a clip set as one .zip
    if (!can(sess, 'export')) return send(res, 403, { error: 'Not allowed' });
    try { const f = cams.setZipPath(url.searchParams.get('name')); const st = fs.statSync(f); res.writeHead(200, { 'Content-Type': /\.mp4$/.test(f) ? 'video/mp4' : 'application/zip', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(path.basename(f)) }); return fs.createReadStream(f).pipe(res); } catch (e) { return send(res, 404, { error: e.message }); }
  }
  if (url.pathname.startsWith('/cam/')) {          // the camera engine, only for signed-in screens
    if (!sess) return send(res, 401, { error: 'Sign in required' });
    const up = http.request({ host: '127.0.0.1', port: G2R_PORT, method: req.method, path: req.url.slice(4), headers: Object.assign({}, req.headers, { host: '127.0.0.1:' + G2R_PORT }) }, (r2) => {
      res.writeHead(r2.statusCode, r2.headers); r2.pipe(res);
    });
    up.on('error', () => send(res, 502, { error: 'Camera engine is starting — try again in a moment' }));
    return req.pipe(up);
  }
  // Native app updates: build-mac.sh copies the notarized DMG and mac.json into data/app on the hub; the Mac app checks here.
  if (key === 'GET /api/app/mac' && sess) {
    try { return send(res, 200, JSON.parse(fs.readFileSync(path.join(DATA, 'app', 'mac.json'), 'utf8'))); } catch (e) { return send(res, 200, { version: null }); }
  }
  if (key === 'GET /api/app/mac/download' && sess) {
    let j = {}; try { j = JSON.parse(fs.readFileSync(path.join(DATA, 'app', 'mac.json'), 'utf8')); } catch (e) { return send(res, 404, { error: 'No update on the hub' }); }
    const f = path.join(DATA, 'app', path.basename(String(j.file || '')));
    if (!j.file || !fs.existsSync(f)) return send(res, 404, { error: 'No update on the hub' });
    res.writeHead(200, { 'Content-Type': 'application/x-apple-diskimage', 'Content-Length': fs.statSync(f).size, 'Content-Disposition': 'attachment; filename="' + path.basename(f) + '"' });
    return fs.createReadStream(f).pipe(res);
  }
  if (key === 'GET /api/backup' && sess && can(sess, 'admin')) {
    // Settings file (like Home Assistant backups): accounts, rooms, layout, device photos, screens' looks,
    // cameras and (optionally) the Amazon and Ring sign-ins. Import it on another computer or hub.
    const signins = url.searchParams.get('signins') !== '0';
    const config = JSON.parse(JSON.stringify(store.config));
    if (!signins) { delete config.cookieData; delete config.ringToken; delete config.ringAccounts; delete config.wyze; }
    const images = {};
    try { fs.readdirSync(IMG).forEach((f) => { if (/^[\w.:-]+\.(png|jpe?g)$/i.test(f)) images[f] = fs.readFileSync(path.join(IMG, f)).toString('base64'); }); } catch (e) { /* none */ }
    const out = { app: 'valu-dash', kind: 'settings', version: require('../package.json').version, made: new Date().toISOString(), home: store.config.homeName || 'My Home', signins, config, layout: store.layout, images };
    const name = `Valu Dash settings - ${String(out.home).replace(/[^\w -]+/g, '')} - ${new Date().toISOString().slice(0, 10)}.valudash`;
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' }, SEC));
    return res.end(JSON.stringify(out));
  }
  if (key === 'POST /api/restore' && sess && can(sess, 'admin')) {
    try {
      const b = await body(req, 150e6), bk = b.file || {};
      if (bk.app !== 'valu-dash' || !bk.config) throw new Error('That isn’t a Valu Dash settings file');
      const cur = store.config, incoming = bk.config;
      // Keep everyone who can sign in here now, and add the people from the file.
      const users = (cur.users || []).slice();
      (incoming.users || []).forEach((u) => { if (!users.some((x) => x.username.toLowerCase() === u.username.toLowerCase())) users.push(u); });
      const clients = Object.assign({}, incoming.clients || {}, cur.clients || {});
      const keepHere = { users, clients, internet: cur.internet, externalUrl: cur.externalUrl };
      if (b.signins === false || !bk.signins) { keepHere.cookieData = cur.cookieData; keepHere.ringToken = cur.ringToken; keepHere.ringAccounts = cur.ringAccounts; keepHere.wyze = cur.wyze; }
      if (process.env.VALU_LOCAL) keepHere.cams = Object.assign({}, incoming.cams || {}, { recording: (cur.cams || {}).recording || {} });
      Object.keys(cur).forEach((k) => delete cur[k]);
      Object.assign(cur, incoming, keepHere);
      store.saveConfig({});
      if (bk.layout) store.saveLayout(bk.layout);
      let n = 0;
      Object.keys(bk.images || {}).forEach((f) => { if (/^[\w.:-]+\.(png|jpe?g)$/i.test(f)) { fs.writeFileSync(path.join(IMG, f), Buffer.from(bk.images[f], 'base64')); n++; } });
      // reconnect with what came in
      alexa.stop(); alexa.start(); ring.stop(); ring.start().finally(() => cams.reload());
      push();
      return send(res, 200, { ok: true, home: cur.homeName || 'My Home', images: n });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (key === 'GET /api/voice/clip') {   // a spoken reply (mp3), kept 10 minutes
    if (!sess) return send(res, 401, { error: 'Sign in required' });
    const buf = voice.clip(url.searchParams.get('id')); if (!buf) return send(res, 404, { error: 'That reply has expired' });
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=600' }); return res.end(buf);
  }
  const route = routes[req.method + ' ' + url.pathname];
  if (route) {
    try { send(res, 200, await route(req.method === 'POST' ? await body(req) : {}, { req, res, sess, ip, wantToken: req.headers['x-valu-token'] === '1' })); }
    catch (e) { send(res, 400, { error: e.message || String(e) }); }
    return;
  }
  if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
  if (url.pathname.startsWith('/img/')) {
    const f = path.join(IMG, path.basename(url.pathname));
    return fs.readFile(f, (err, buf) => {
      if (err) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': f.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'max-age=31536000, immutable' });
      res.end(buf);
    });
  }
  if (url.pathname.startsWith('/vendor/three/') || url.pathname.startsWith('/vendor/three-addons/')) {   // 3D house library
    let base; try { base = path.dirname(require.resolve('three')); } catch (e) { return send(res, 404, { error: 'Not found' }); }
    if (url.pathname.startsWith('/vendor/three-addons/')) base = path.join(base, '..', 'examples', 'jsm');
    const rel = decodeURIComponent(url.pathname.replace(/^\/vendor\/three(-addons)?\//, '')), f = path.normalize(path.join(base, rel));
    if (!f.startsWith(base + path.sep) || !/\.js$/.test(f)) return send(res, 404, { error: 'Not found' });
    return fs.readFile(f, (err, buf) => { if (err) return send(res, 404, { error: 'Not found' }); res.writeHead(200, Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=604800' }, SEC)); res.end(buf); });
  }
  // Stand-alone home-screen apps (Lists, Reminders): same page, own name, icon and start address.
  const SOLO = { lists: 'Lists', reminders: 'Reminders' };
  // Home-screen shortcuts: a manifest for any page (so "Add to Home Screen" opens that page) and its own icon
  if (url.pathname === '/app.webmanifest') {
    return fs.readFile(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8', (err, txt) => {
      if (err) return send(res, 404, { error: 'Not found' });
      const m = JSON.parse(txt), st = String(url.searchParams.get('start') || '/'), nm = String(url.searchParams.get('name') || 'Valu Dash').slice(0, 30), ic = String(url.searchParams.get('icon') || '');
      const start = /^\/(?!\/)/.test(st) ? st : '/';
      Object.assign(m, { name: nm, short_name: nm, start_url: start, scope: '/', id: 'valu-dash-' + require('crypto').createHash('md5').update(start).digest('hex').slice(0, 10) });
      if (/^[a-z0-9-]{1,40}$/.test(ic) && fs.existsSync(path.join(DATA, 'homeicons', ic + '.png'))) m.icons = [{ src: '/homeicon/' + ic + '.png', sizes: '180x180', type: 'image/png', purpose: 'any' }];
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' }, SEC)); res.end(JSON.stringify(m));
    });
  }
  // App icons for the Fire TV remote: each service's own icon from its own website (like a browser's bookmark icons), cached.
  if (url.pathname.startsWith('/appicon/')) {
    const DOM = { netflix: 'netflix.com', youtube: 'youtube.com', 'prime-video': 'primevideo.com', 'disney': 'disneyplus.com', hulu: 'hulu.com', max: 'max.com', peacock: 'peacocktv.com', 'paramount': 'paramountplus.com', 'apple-tv': 'tv.apple.com', 'youtube-tv': 'tv.youtube.com', plex: 'plex.tv', spotify: 'spotify.com', tubi: 'tubitv.com', 'pluto-tv': 'pluto.tv', espn: 'espn.com', sling: 'sling.com', kodi: 'kodi.tv', downloader: 'aftvnews.com' };
    const k = path.basename(url.pathname, '.png'), dom = DOM[k]; if (!dom) return send(res, 404, { error: 'Not found' });
    const dir = path.join(DATA, 'appicons'), f = path.join(dir, k + '.img');
    const out = (buf, type) => { res.writeHead(200, { 'Content-Type': type || 'image/png', 'Cache-Control': 'max-age=604800' }); res.end(buf); };
    if (fs.existsSync(f)) return out(fs.readFileSync(f), fs.existsSync(f + '.t') ? fs.readFileSync(f + '.t', 'utf8') : 'image/png');
    return (async () => {
      for (const u of ['https://' + dom + '/apple-touch-icon.png', 'https://www.google.com/s2/favicons?sz=128&domain=' + dom]) {
        try { const r = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0' } }); const t = r.headers.get('content-type') || ''; if (!r.ok || !/^image\//.test(t)) continue; const buf = Buffer.from(await r.arrayBuffer()); if (buf.length < 300) continue; fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, buf); fs.writeFileSync(f + '.t', t); return out(buf, t); } catch (e) { /* try the next */ }
      }
      send(res, 404, { error: 'No icon' });
    })();
  }
  if (url.pathname.startsWith('/homeicon/')) {
    const k = path.basename(url.pathname, '.png'); if (!/^[a-z0-9-]{1,40}$/.test(k)) return send(res, 404, { error: 'Not found' });
    return fs.readFile(path.join(DATA, 'homeicons', k + '.png'), (err, buf) => { if (err) return send(res, 404, { error: 'Not found' }); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' }); res.end(buf); });
  }
  const solo = url.pathname.match(/^\/(lists|reminders)$/), soloMan = url.pathname.match(/^\/app-(lists|reminders)\.webmanifest$/);
  if (soloMan) {
    return fs.readFile(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8', (err, txt) => {
      if (err) return send(res, 404, { error: 'Not found' });
      const m = JSON.parse(txt), k = soloMan[1];
      Object.assign(m, { name: SOLO[k], short_name: SOLO[k], id: 'valu-dash-' + k, start_url: '/' + k, scope: '/', icons: [{ src: 'icon-' + k + '-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }, { src: 'icon-' + k + '-192.png', sizes: '192x192', type: 'image/png' }] });
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' }, SEC)); res.end(JSON.stringify(m));
    });
  }
  if (solo) {
    return fs.readFile(path.join(PUBLIC, 'index.html'), 'utf8', (err, html) => {
      if (err) return send(res, 404, { error: 'Not found' });
      const k = solo[1];
      html = html.replace('href="manifest.webmanifest"', `href="app-${k}.webmanifest"`).replace('href="apple-touch-icon.png"', `href="apple-touch-icon-${k}.png"`)
        .replace('content="Valu Dash">', `content="${SOLO[k]}">`).replace('<title>Valu Dash</title>', `<title>${SOLO[k]}</title>`);
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, SEC)); res.end(html);
    });
  }
  let file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'Forbidden' });
  // The page is big (2+ MB). Send it compressed, and when the screen already has this exact version, send nothing at all
  // (304) — opening the app then doesn't re-download it. "no-cache" still makes every open check for a newer version.
  fs.stat(file, (e0, st) => {
    if (e0 || !st.isFile()) return send(res, 404, { error: 'Not found' });
    const etag = '"' + st.size.toString(36) + '-' + Math.floor(st.mtimeMs).toString(36) + '"', type = MIME[path.extname(file)] || 'application/octet-stream';
    const head = Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding' }, SEC);
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); return res.end(); }
    const zipOk = /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg)/.test(type) && st.size > 1024;
    const key = file + '|' + etag, Z = (global.__vdZip = global.__vdZip || new Map());
    if (zipOk && Z.has(key)) { res.writeHead(200, Object.assign(head, { 'Content-Encoding': 'gzip', 'Content-Length': Z.get(key).length })); return res.end(Z.get(key)); }
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, { error: 'Not found' });
      if (!zipOk) { res.writeHead(200, Object.assign(head, { 'Content-Length': buf.length })); return res.end(buf); }
      require('zlib').gzip(buf, { level: 6 }, (ze, gz) => {
        if (ze) { res.writeHead(200, Object.assign(head, { 'Content-Length': buf.length })); return res.end(buf); }
        for (const k of Z.keys()) if (k.startsWith(file + '|')) Z.delete(k);
        Z.set(key, gz); res.writeHead(200, Object.assign(head, { 'Content-Encoding': 'gzip', 'Content-Length': gz.length })); res.end(gz);
      });
    });
  });
});

// Live video signalling (WebSocket) to the camera engine, only for signed-in screens.
server.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req);
  const ws = getSession(req);
  if ((!isHome(ip) && !store.config.internet) || !req.url.startsWith('/cam/') || !ws || ws.demo || !can(ws, 'live') || (!isHome(ip) && !can(ws, 'remote'))) { socket.destroy(); return; }
  const up = net.connect(G2R_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url.slice(4)} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${/^host$/i.test(req.rawHeaders[i]) ? '127.0.0.1:' + G2R_PORT : req.rawHeaders[i + 1]}`);
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    up.setNoDelay(true); socket.setNoDelay(true);   // send video packets immediately
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
});

function start() {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`Valu Dash hub running:  http://${IP}:${PORT}   (Amazon sign-in port ${LOGIN_PORT})`);
      try { mergeDupRooms(); } catch (e) { console.log('[rooms] merge', e.message); }
      updates.start(); alexa.start(); govee.start(); brands.start(); insights.start(); climate.start(); calendars.start(schedulePush); gcal.refresh().then(schedulePush); setInterval(() => gcal.refresh().then(schedulePush), 5 * 6e4); wled.start(schedulePush); smartthings.start(schedulePush);
      ring.start().finally(() => { cams.start(); ai.start(); homekit.start(); });
      resolve({ port: PORT, ip: IP, url: `http://${IP}:${PORT}` });
    });
  });
}

module.exports = { start, alexa, ring, cams, ai, smartthings, health };
// 0.7.174: one unexpected error anywhere used to end the whole hub (Docker restarted it — 15 times in 28 minutes on Dec 9,
// each restart dropping every camera). Log it and keep running. The usual one is Node's own fetch failing an internal
// check when a device closes a connection ("assert(!this.paused)"); nothing of ours is left half-done by it.
let oopsN = 0, oopsAt = 0;
const oops = (kind) => (e) => {
  oopsN++; if (Date.now() - oopsAt < 5000 && oopsN > 3) return; oopsAt = Date.now();
  console.error(`[hub] kept running after an unexpected error (${kind}, #${oopsN}):`, e && e.stack ? String(e.stack).split('\n').slice(0, 6).join('\n') : e);
};
if (require.main === module) { process.on('uncaughtException', oops('uncaught')); process.on('unhandledRejection', oops('rejection')); }
if (require.main === module) start().catch((e) => { console.error(e.message); process.exit(1); });

setTimeout(function gvSync() { try { if (govee.key && govee.key()) govee.cloudSync(shown().visible.concat(shown().hidden)).then((r) => console.log('[govee] account matched', r.matched, 'of', r.devices), (e) => console.log('[govee] account sync', e.message)); } catch (e) { /* */ } setTimeout(gvSync, 6 * 3600e3); }, 120e3);
