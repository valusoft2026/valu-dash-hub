'use strict';
// Wraps alexa-remote2 (the unofficial Alexa cloud API that Home Assistant / ioBroker also use).
// Amazon changes this API without notice - if something stops working, update alexa-remote2 first.
const EventEmitter = require('events');
const http = require('http');

// Amazon's newer sign-in pages tell the browser to switch every link to https
// (Content-Security-Policy "upgrade-insecure-requests" / HSTS). The sign-in helper speaks plain http
// on your home network, so those instructions break sign-in ("Safari can't establish a secure
// connection"). Strip them from pages that pass through the sign-in port only.
const LOGIN_PORT = +process.env.VALU_LOGIN_PORT || 47824;
const SEC_HDR = /^(content-security-policy(-report-only)?|strict-transport-security)$/i;
const isLogin = (res) => { try { return !!(res.req && res.req.socket && res.req.socket.localPort === LOGIN_PORT); } catch (e) { return false; } };
const scrub = (chunk) => {
  if (typeof chunk === 'string') return chunk.replace(/upgrade-insecure-requests/gi, (m) => ' '.repeat(m.length)).replace(/block-all-mixed-content/gi, (m) => ' '.repeat(m.length));
  if (Buffer.isBuffer(chunk) && chunk.includes('upgrade-insecure') ) return Buffer.from(scrub(chunk.toString('latin1')), 'latin1');
  return chunk;
};
if (!http.ServerResponse.prototype.__valuLogin) {
  const P = http.ServerResponse.prototype, wh = P.writeHead, wr = P.write, en = P.end;
  P.__valuLogin = true;
  P.writeHead = function (code, a, b) {
    if (isLogin(this)) {
      try {
        Object.keys(this.getHeaders()).forEach((k) => { if (SEC_HDR.test(k)) this.removeHeader(k); });
        [a, b].forEach((h) => { if (h && typeof h === 'object' && !Array.isArray(h)) Object.keys(h).forEach((k) => { if (SEC_HDR.test(k)) delete h[k]; }); });
        this.__valuPlain = !this.getHeader('content-encoding') && !((a && a['content-encoding']) || (b && b['content-encoding']));
      } catch (e) { /* leave it */ }
    }
    return wh.apply(this, arguments);
  };
  const em = http.Server.prototype.emit;
  http.Server.prototype.emit = function (ev, req) {
    if (ev === 'request' && req && req.socket && req.socket.localPort === LOGIN_PORT) delete req.headers['accept-encoding'];   // plain pages, so the line above can be removed
    return em.apply(this, arguments);
  };
  P.write = function (chunk) { if (this.__valuPlain) arguments[0] = scrub(chunk); return wr.apply(this, arguments); };
  P.end = function (chunk) { if (this.__valuPlain && chunk && typeof chunk !== 'function') arguments[0] = scrub(chunk); return en.apply(this, arguments); };
}


let AlexaRemote = null;
try { AlexaRemote = require('alexa-remote2'); } catch (e) { /* not installed yet: demo only */ }

// Smart-home appliance types -> our device types
const SH_TYPE = {
  LIGHT: 'light', SMARTPLUG: 'plug', SWITCH: 'plug', SMARTLOCK: 'lock',
  THERMOSTAT: 'thermostat', CONTACT_SENSOR: 'sensor', MOTION_SENSOR: 'sensor',
  CAMERA: 'camera', TV: 'tv'
};
// Alexa device families we show (speakers, Shows, Fire TV)
const SPEAKER_FAMILIES = new Set(['ECHO', 'KNIGHT', 'ROOK', 'TABLET']);
const TV_FAMILIES = new Set(['FIRE_TV']);

// Work out what a smart-home device really is: Amazon's type list first, then what it can do
// (brightness/colour = light), then its name. Printers, routers etc. are info-only ("other");
// Alexa scenes (e.g. "Turn Mac off") are run from the Routines page.
// Names sometimes arrive garbled (Momâ€™s → Mom’s): undo the double encoding.
function fixText(t) { if (!/[ÃÂâ][\x80-\xBF€™œ]/.test(t)) return t; try { const b = Buffer.from(t, 'latin1').toString('utf8'); return /\uFFFD/.test(b) ? t.replace(/â€™/g, '’').replace(/â€œ|â€\u009d/g, '"') : b; } catch (e) { return t; } }
function classify(o) {
  const types = (o.applianceTypes || []).map(String), name = String(o.friendlyName || '').toLowerCase();
  const caps = (o.capabilities || []).map((c) => String(c.interfaceName || c.capabilityType || (c.capability && c.capability.name) || ''));
  const has = (i) => caps.some((c) => c.includes(i)), t = (x) => types.includes(x);
  const desc = (String(o.friendlyDescription || o.description || '') + ' ' + String(o.modelName || '')).toLowerCase();
  if (t('SCENE_TRIGGER') || t('ACTIVITY_TRIGGER') || has('SceneController') || /\bpreset\b|\bscene\b|\bdiy\b|\bmode\b$/.test(name) || /^(turn|start|stop|run)\b/.test(name)) return { type: 'scene' };
  const maker = String(o.manufacturerName || '').toLowerCase();
  if (/\bt110\b|contact sensor|door sensor|window sensor/.test(desc + ' ' + name)) return { type: 'sensor', kind: 'contact' };
  if (/\bt100\b|motion sensor/.test(desc + ' ' + name)) return { type: 'sensor', kind: 'motion' };
  if (t('PRINTER') || t('NETWORK_HARDWARE') || t('ROUTER') || t('COMPUTER') && !has('PowerController') ||
      (/\b(printer|laserjet|officejet|deskjet|epson|router|eero|orbi|mesh|access point|modem|hub|hub 2|zenwifi)\b/.test(name + ' ' + desc)) ||
      (/^ring(\.com)?$/.test(maker.trim()) && !t('CAMERA') && !has('CameraStreamController'))) return { type: 'other' };
  if (t('CAMERA') || has('CameraStreamController')) return { type: 'camera' };
  if (t('GARAGE_DOOR') || /garage\s*door|garage opener|\bmyq\b/i.test(name + ' ' + desc)) return { type: 'lock', kind: 'garage' };
  if (t('SMARTLOCK') || has('LockController')) return { type: 'lock' };
  if (t('THERMOSTAT') || has('ThermostatController')) return { type: 'thermostat' };
  if (t('MOTION_SENSOR')) return { type: 'sensor', kind: 'motion' };
  if (t('CONTACT_SENSOR')) return { type: 'sensor', kind: 'contact' };
  if (t('TV') || t('STREAMING_DEVICE') || t('SET_TOP_BOX') || has('ChannelController')) return { type: 'tv' };
  if (t('FAN') || /\bfan\b/.test(name) && !/light|rgb|lamp/.test(name)) return { type: 'plug', kind: 'fan' };
  if (t('LIGHT') || has('ColorController') || has('ColorTemperatureController') || has('BrightnessController') ||
      /\b(lights?|lamps?|bulbs?|ceiling|garland|icicle|strip|rgb|led|chandelier|sconce|lantern|curtain|string lights|fairy|neon|nanoleaf|lifx)\b/.test(name + ' ' + desc) && !/\bswitchbot\b|\bbot\b/.test(desc)) {
    return { type: 'light', kind: /\b(icicle|curtain|garland|string|fairy|strip|rope|neon|permanent)\b/.test(name + ' ' + desc) ? 'string' : undefined };
  }
  return { type: 'plug' };
}

function walk(o, fn, seen) {
  seen = seen || new Set();
  if (!o || typeof o !== 'object' || seen.has(o)) return;
  seen.add(o);
  fn(o);
  for (const k of Object.keys(o)) walk(o[k], fn, seen);
}
const toF = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  return v.scale === 'CELSIUS' ? v.value * 9 / 5 + 32 : v.value;
};

class AlexaService extends EventEmitter {
  constructor(store, opts) {
    super();
    this.store = store;
    this.ip = opts.ip;
    this.proxyPort = opts.proxyPort || 47824;
    this.alexa = null;
    this.status = { mode: 'demo', message: 'Not signed in to Amazon' };
    this.speakers = [];
    this.appliances = [];
    this.routines = [];
    this.states = {};
    this.timer = null;
  }

  setStatus(mode, message, extra) {
    this.status = Object.assign({ mode, message: message || '' }, extra || {});
    this.emit('update');
  }

  call(name, ...args) {
    const a = this.alexa;
    if (!a || typeof a[name] !== 'function') return Promise.reject(new Error(`Alexa API "${name}" not available`));
    // Never wait forever on Amazon: a request that doesn't answer fails after 25 s.
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`Amazon didn't answer (${name})`)), 25000);
      try { a[name](...args, (err, r) => { clearTimeout(t); err ? rej(err) : res(r); }); } catch (e) { clearTimeout(t); rej(e); }
    });
  }

  async start() {
    const c = this.store.config.cookieData;
    if (c && AlexaRemote) this.init(c).catch((e) => this.setStatus('error', e.message || String(e)));
  }

  connect(host) {
    if (!AlexaRemote) throw new Error('alexa-remote2 is not installed - run npm install');
    // the sign-in page is reached through the hub itself (https://<your address>/amazon-signin/), so it works away from home;
    // the sign-in helper keeps using the hub's own address behind that
    this.stop();
    const loginUrl = `http://${this.ip}:${this.proxyPort}/`;
    this.setStatus('signing-in', 'Open the sign-in page and log in to Amazon', { loginUrl });
    this.init(null).catch((e) => this.setStatus('error', e.message || String(e)));
    return loginUrl;
  }

  disconnect() {
    this.stop();
    this.store.saveConfig({ cookieData: null });
    this.speakers = []; this.appliances = []; this.routines = []; this.states = {};
    this.setStatus('demo', 'Signed out');
  }

  stop() {
    clearInterval(this.timer); this.timer = null;
    if (this.alexa) { try { this.alexa.stop(); } catch (e) { /* ignore */ } }
    this.alexa = null;
  }

  init(cookieData) {
    return new Promise((resolve, reject) => {
      const a = new AlexaRemote();
      this.alexa = a;
      a.on('cookie', () => { this.store.saveConfig({ cookieData: a.cookieData }); });
      a.init({
        cookie: cookieData || undefined,
        formerRegistrationData: cookieData || undefined,
        proxyOnly: true,
        proxyOwnIp: this.ip,
        proxyPort: this.proxyPort,
        proxyListenBind: '0.0.0.0',
        proxyLogLevel: 'warn',
        bluetooth: false,
        useWsMqtt: false,
        alexaServiceHost: 'pitangui.amazon.com',
        amazonPage: 'amazon.com',
        acceptLanguage: 'en-US',
        amazonPageProxyLanguage: 'en_US',
        cookieRefreshInterval: 5 * 24 * 60 * 60 * 1000
      }, (err) => {
        if (err) {
          const msg = String(err.message || err);
          // No cookie yet: alexa-remote2 starts its login proxy and calls back again after login.
          if (/login|proxy|open http/i.test(msg)) {
            this.setStatus('signing-in', 'Open the sign-in page and log in to Amazon', { loginUrl: `http://${this.ip}:${this.proxyPort}/` });
            return;
          }
          return reject(err);
        }
        this.onReady().then(resolve, reject);
      });
    });
  }

  async onReady() {
    this.setStatus('live', 'Connected to Amazon');
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (!this.polling) this.poll().catch((e) => { this.pollErrors = [String(e && e.message || e)]; }); }, 30000);
    // the device list itself: read again every 10 minutes, so devices from a skill you disabled (or a device you
    // removed in the Alexa app) disappear here too, and new ones show up
    clearInterval(this.listTimer);
    this.listTimer = setInterval(() => { this.refresh().catch(() => {}); }, 10 * 60e3);
    await this.refresh().catch((e) => { this.pollErrors = ['refresh: ' + (e && e.message || e)]; });
  }

  async refresh() {
    const devs = await this.call('getDevices');
    this.audioGroups = (devs && devs.devices || []).filter((d) => d.deviceFamily === 'WHA').map((d) => ({ serial: d.serialNumber, name: d.accountName, stereo: d.deviceType === 'AP1F6KUH00XPV' }));
    this.speakers = (devs && devs.devices || [])
      .filter((d) => SPEAKER_FAMILIES.has(d.deviceFamily) || TV_FAMILIES.has(d.deviceFamily))
      .map((d) => ({
        id: 'echo:' + d.serialNumber,
        serial: d.serialNumber,
        name: d.accountName,
        type: TV_FAMILIES.has(d.deviceFamily) ? 'tv' : 'echo',
        family: d.deviceFamily,
        dtype: d.deviceType,
        online: d.online !== false
      }));

    const sh = await this.call('getSmarthomeDevices').catch(() => null);
    const found = new Map();
    walk(sh, (o) => {
      if (o.applianceId && o.friendlyName && !found.has(o.applianceId)) found.set(o.applianceId, o);
    });
    // Amazon keeps two names: the one on the endpoint (what the Alexa app shows, follows renames) and an older
    // copy that can stay stuck on the factory name ("Smart Wall Switch"). Always use the one the app shows.
    const v2 = await this.call('getSmarthomeDevicesV2').catch(() => null);
    (Array.isArray(v2) ? v2 : []).forEach((e) => {
      const la = e && e.legacyAppliance, o = la && la.applianceId && found.get(la.applianceId);
      if (!o) return;
      const nm = String(e.friendlyName || '').trim();
      if (nm) { if (nm !== o.friendlyName) o.factoryName = o.friendlyName; o.friendlyName = nm; }
      o.endpointGql = e.id || e.endpointId || '';
      const cat = e.displayCategories && e.displayCategories.primary && e.displayCategories.primary.value;
      if (cat) o.displayCat = String(cat);
    });
    const speakerSerials = new Set(this.speakers.map((x) => x.serial)), speakerNames = new Set(this.speakers.map((x) => String(x.name).toLowerCase()));
    const seenKey = new Map();
    this.appliances = [];
    [...found.values()].forEach((o) => {
      if ((o.applianceTypes || []).includes('ALEXA_VOICE_ENABLED')) return;
      const serial = o.alexaDeviceIdentifierList && o.alexaDeviceIdentifierList[0] && o.alexaDeviceIdentifierList[0].dmsDeviceSerialNumber;
      if (serial && speakerSerials.has(serial)) return;                    // the Echo/Fire TV itself, already listed
      const c = classify(o), name = fixText(String(o.friendlyName).trim());
      if (c.type === 'tv' && (/^(tv|television)$/i.test(name) || speakerNames.has(name.toLowerCase()))) return;   // the TV a Fire TV controls, or a copy
      const reach = !o.applianceNetworkState || o.applianceNetworkState.reachability !== 'NOT_REACHABLE';
      const key = name.toLowerCase() + '|' + c.type, prev = seenKey.get(key);
      // Same name + kind listed twice: usually one live copy and one stale copy — keep the live one. Two that
      // both answer are two real devices that happen to share a name (two "Smart Plug"s), so keep both.
      if (prev && !(prev.reach && reach)) { if (!prev.reach && reach) Object.assign(prev, { reach, id: 'sh:' + o.applianceId, raw: o.applianceId, entityId: o.entityId || o.applianceId }); return; }
      const ap = {
        id: 'sh:' + o.applianceId, raw: o.applianceId,
        entityId: o.entityId || o.applianceId, endpointId: o.endpointId || serial, gqlId: [o.endpointGql, o.id, o.endpointId].find((x) => /^amzn1\.alexa\.endpoint/.test(String(x || ''))) || '',
        name, type: c.type, kind: c.kind, reach,
        maker: String(o.manufacturerName || '').replace(/\s*(inc\.?|llc|ltd\.?|co\.?)$/i, '').trim(),
        model: String(o.modelName || '').trim(), about: String(o.friendlyDescription || o.description || '').trim()
      };
      if (c.type === 'light') {   // does this light do colour, or only white / brightness?
        const capn = (o.capabilities || []).map((x) => String(x.interfaceName || x.capabilityType || ''));
        if (capn.length) { ap.rgb = capn.some((x) => /ColorController$/i.test(x) && !/Temperature/i.test(x)); ap.ct = capn.some((x) => /ColorTemperatureController/i.test(x)); }
      }
      if (c.type === 'thermostat') {   // what this thermostat says it can do (modes), so the page only offers those
        const tc = (o.capabilities || []).find((x) => /ThermostatController/i.test(String(x.interfaceName || x.capabilityType || '')));
        const sm = tc && tc.configuration && tc.configuration.supportedModes;
        const modes = (Array.isArray(sm) ? sm : []).map((m) => String(m && m.value || m).toLowerCase()).filter((m) => /^(heat|cool|auto|off|eco)$/.test(m));
        if (modes.length) ap.modes = modes;
      }
      seenKey.set(key, ap); this.appliances.push(ap);
    });

    const rts = await this.call('getAutomationRoutines', 2000).catch(() => []);
    this.routines = (Array.isArray(rts) ? rts : []).map((r) => {
      const trig = (r.triggers || [])[0] || {};
      const utter = trig.payload && trig.payload.utterance;
      const name = r.name || (utter ? utter.charAt(0).toUpperCase() + utter.slice(1) : 'Routine');
      return {
        id: r.automationId,
        name,
        trigger: utter ? `“Alexa, ${utter}”` : (trig.payload && trig.payload.schedule ? 'Scheduled' : 'Custom trigger'),
        icon: /night|bed|sleep/i.test(name) ? 'moon' : /morning|wake/i.test(name) ? 'sun' : /movie|tv/i.test(name) ? 'film' : /leav|away/i.test(name) ? 'door' : /home|arriv/i.test(name) ? 'home' : 'play',
        raw: r
      };
    });
    this.emit('update');
    this.poll().catch((e) => { this.pollErrors = [String(e && e.message || e)]; });
  }

  async poll() {
    if (this.polling) return;
    this.polling = true; this.pollStarted = Date.now();
    try { await this.pollOnce(); } finally { this.polling = false; this.pollDone = Date.now(); }
  }
  graphql(query, variables) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout')), 25000);
      this.alexa.httpsGet('/nexus/v1/graphql', (err, r) => { clearTimeout(t); if (err) return rej(err); if (r && r.errors && r.errors.length && !r.data) return rej(new Error(r.errors[0].message || 'graphql error')); res(r && r.data); },
        { method: 'POST', data: JSON.stringify({ query, variables }), timeout: 25000 });
    });
  }
  async pollGraph(list) {
    const byEp = new Map(); list.forEach((a) => { if (a.gqlId || a.endpointId) byEp.set(a.gqlId || a.endpointId, a); });
    const ids = [...byEp.keys()]; if (!ids.length) return 0;
    const props = this.graphProps || 'name __typename ... on Power { powerStateValue } ... on Brightness { brightnessStateValue } ... on Lock { lockStateValue }';
    const q = `query getStates($endpointIds: [String]!) { listEndpoints(listEndpointsInput: { latencyTolerance: LOW, endpointIds: $endpointIds, includeHouseholdDevices: true }) { endpoints { endpointId: id features { name instance properties { ${props} } } } } }`;
    let got = 0;
    for (let i = 0; i < ids.length; i += 50) {
      let d;
      try { d = await this.graphql(q, { endpointIds: ids.slice(i, i + 50) }); }
      catch (e) { if (!this.graphProps) { this.graphProps = 'name __typename ... on Power { powerStateValue }'; this.pollErrors.push('graphql full: ' + e.message); return this.pollGraph(list); } throw e; }
      ((d && d.listEndpoints && d.listEndpoints.endpoints) || []).forEach((ep) => {
        const ap = byEp.get(ep.endpointId); if (!ap) return;
        const st = this.states[ap.entityId] || (this.states[ap.entityId] = {}); let any = false;
        (ep.features || []).forEach((f) => (f.properties || []).forEach((p) => {
          if (p.powerStateValue) { st.on = p.powerStateValue === 'ON'; any = true; }
          if (p.brightnessStateValue != null) { st.level = Math.round(+p.brightnessStateValue); any = true; }
          if (p.lockStateValue) { st.locked = p.lockStateValue === 'LOCKED'; any = true; }
        }));
        if (any) got++;
      });
    }
    return got;
  }
  // Ask Amazon for one device's state right now (fresh reading, not its cached copy).
  async refreshOne(id) {
    const ap = this.appliances.find((a) => a.id === id); if (!ap) return null;
    if (this.held) this.held.delete(ap.entityId);
    const got = await this.pollGraph([ap]).catch(() => 0);
    this.emit('update');
    const st = this.states[ap.entityId] || {};
    return { fresh: !!got, on: st.on, level: st.level };
  }
  async pollOnce() {
    // Amazon's state service wants the appliance id (not the entity uuid). Ask with that, map answers back.
    const list = this.appliances.filter((a) => a.type !== 'scene' && a.type !== 'other');
    const byKey = new Map(); list.forEach((a) => { byKey.set(a.raw, a); byKey.set(a.entityId, a); });
    const useRaw = this.pollMode !== 'entity';
    const ids = list.map((a) => (useRaw ? a.raw : a.entityId));
    let got = 0;
    this.pollErrors = [];
    for (let i = 0; i < ids.length; i += 40) {
      this.pollStage = `asking Amazon for devices ${i + 1}-${Math.min(ids.length, i + 40)} of ${ids.length} (${useRaw ? 'appliance ids' : 'entity ids'})`;
      const r = await this.call('querySmarthomeDevices', ids.slice(i, i + 40), 'APPLIANCE', 15000).catch((e) => { this.pollErrors.push(String(e && e.message || e)); return null; });
      (r && r.errors || []).slice(0, 3).forEach((e) => this.pollErrors.push((e.code || '') + ' ' + (e.entity && e.entity.entityId || '')));
      (r && r.deviceStates || []).forEach((s) => {
        const key = s.entity && s.entity.entityId, ap = key && byKey.get(key);
        if (!ap) return;
        got++;
        const id = ap.entityId;
        const st = this.states[id] || (this.states[id] = {});
        const cmdAt = (this.cmdAt && this.cmdAt.get(id)) || 0;
        (s.capabilityStates || []).forEach((cs) => {
          let c; try { c = typeof cs === 'string' ? JSON.parse(cs) : cs; } catch (e) { return; }
          // Amazon often answers with an old, cached reading (Govee, Tuya…). A reading taken before our last
          // command is out of date — ignore it, so the switch doesn't flip back on its own.
          // …but only for a short while. Some devices never get a fresh sample time, and ignoring them for ever
          // left a light showing On long after it was switched off somewhere else.
          if (cmdAt && Date.now() - cmdAt < 90000 && c.timeOfSample && Date.parse(c.timeOfSample) < cmdAt) return;
          switch (c.name) {
            case 'powerState': st.on = c.value === 'ON'; break;
            case 'brightness': st.level = c.value; break;
            case 'lockState': st.locked = c.value === 'LOCKED'; break;
            case 'mode': if (/Position\.(Up|Down|Open|Closed)/i.test(String(c.value))) st.locked = /Down|Closed/i.test(String(c.value)); break;
            case 'detectionState': st.active = c.value === 'DETECTED'; st.open = c.value === 'DETECTED'; break;
            case 'temperature': st.temp = Math.round(toF(c.value)); break;
            case 'targetSetpoint': st.target = Math.round(toF(c.value)); break;
            case 'lowerSetpoint': st.low = Math.round(toF(c.value)); break;
            case 'upperSetpoint': st.high = Math.round(toF(c.value)); break;
            case 'thermostatMode': st.mode = String(c.value && c.value.value || c.value || '').toLowerCase(); st.heating = st.mode === 'heat'; break;
            case 'connectivity': st.online = !c.value || c.value.value === 'OK'; break;
          }
        });
      });
    }
    // Newer Amazon accounts answer states only through the Alexa app's GraphQL service.
    if (got < list.length / 2) {
      this.pollStage = 'asking Amazon (new method) for device states';
      const g = await this.pollGraph(list).catch((e) => { this.pollErrors.push('graphql: ' + String(e && e.message || e)); return 0; });
      this.pollGraphGot = g; got = Math.max(got, g);
    }
    (this.held || new Map()).forEach((h, id) => { if (h.until < Date.now()) this.held.delete(id); else Object.assign(this.states[id] || (this.states[id] = {}), h.patch); });
    this.pollStage = 'reading speakers and TVs';
    if (!got && list.length) this.pollMode = useRaw ? 'entity' : 'raw';   // nothing came back: try the other id next time
    this.pollGot = got;
    // Now-playing + volume for speakers and TVs (best effort)
    await Promise.all(this.speakers.filter((s) => s.online).map((s) =>
      this.call('getPlayerInfo', s.serial).then((r) => {
        const p = r && r.playerInfo || {};
        s.playing = p.state === 'PLAYING';
        s.track = p.infoText && (p.infoText.title || p.infoText.subText1) || '';
        if (p.volume && typeof p.volume.volume === 'number') s.volume = p.volume.volume;
      }).catch(() => {})));
    this.emit('update');
  }

  devices() {
    const out = [];
    this.appliances.forEach((a) => {
      if (a.type === 'scene' || a.type === 'other') return;
      const st = this.states[a.entityId] || {};
      out.push(Object.assign({ id: a.id, name: a.name, type: a.type, kind: a.kind, maker: a.maker, model: a.model, about: a.about, modes: a.modes, rgb: a.rgb, ct: a.ct }, a.reach ? {} : { online: false, note: 'Not responding' }, st,
        a.kind === 'motion' ? { open: undefined } : a.kind === 'contact' ? { active: undefined } : {}));
    });
    this.speakers.forEach((s) => {
      if (!s.online && /fire|tv/i.test(s.family || '') ) return;                    // old Fire TVs Alexa still remembers
      out.push({ maker: 'Amazon', family: s.family, model: s.family === 'FIRE_TV' ? 'Fire TV' : s.family === 'TABLET' ? 'Fire tablet' : 'Echo', id: s.id, name: s.name, type: s.type, online: s.online, playing: !!s.playing, track: s.track, volume: s.volume, note: s.online ? 'Idle' : 'Offline' });
    });
    // Stereo pairs (two Echos playing as one) show as one speaker you can play music on and set the volume of.
    (this.audioGroups || []).filter((g) => g.stereo).forEach((g) => out.push({ maker: 'Amazon', model: 'Stereo pair', id: 'echo:' + g.serial, name: g.name, type: 'echo', kind: 'stereo', online: true, note: 'Stereo pair' }));
    // Remember the Amazon devices, so if the Amazon sign-in drops (or you sign out / switch platforms) they stay in their
    // rooms — shown as "Amazon not connected" — instead of disappearing until you sign in again.
    if (out.length && this.status.mode === 'live') {
      if (!this.seenAt || Date.now() - this.seenAt > 10 * 60e3) { this.seenAt = Date.now(); this.store.saveConfig({ alexaSeen: out.map((d) => ({ id: d.id, name: d.name, type: d.type, kind: d.kind, maker: d.maker, model: d.model, family: d.family, rgb: d.rgb, ct: d.ct, modes: d.modes })) }); }
      return out;
    }
    if (!out.length && this.status.mode !== 'live') {
      const why = this.status.mode === 'signing-in' ? 'Amazon sign-in in progress' : 'Amazon not connected';
      return (this.store.config.alexaSeen || []).map((d) => Object.assign({}, d, { online: false, stale: true, note: why }));
    }
    return out;
  }

  // Set a device's state from somewhere else (Govee on Wi-Fi) and keep it through Amazon's slower state checks.
  setState(id, patch, holdMs) {
    const ap = this.appliances.find((a) => a.id === id); if (!ap) return;
    const st = this.states[ap.entityId] || (this.states[ap.entityId] = {}); Object.assign(st, patch);
    this.held = this.held || new Map(); this.held.set(ap.entityId, { patch: Object.assign({}, (this.held.get(ap.entityId) || {}).patch, patch), until: Date.now() + (holdMs || 45000) });
    this.emit('update');
  }
  spk(id) { return this.speakers.find((x) => x.id === id) || (this.audioGroups || []).filter((g) => 'echo:' + g.serial === id).map((g) => ({ id, serial: g.serial, name: g.name, type: 'echo', online: true }))[0]; }
  async control(id, patch) {
    if (id.startsWith('sh:')) {
      const ap = this.appliances.find((a) => a.id === id);
      if (!ap) throw new Error('Unknown device');
      const st = this.states[ap.entityId] || (this.states[ap.entityId] = {});
      // Show the new state right away and keep it for 45 s: slow clouds (Govee…) report the old state for a while,
      // and a state check in that window would flip the switch back.
      const keep = Object.assign({}, patch); if ('level' in patch && patch.on !== false) keep.on = true;
      Object.assign(st, keep); this.held = this.held || new Map(); this.held.set(ap.entityId, { patch: keep, until: Date.now() + 45000 }); this.emit('update');
      this.cmdAt = this.cmdAt || new Map(); this.cmdAt.set(ap.entityId, Date.now());
      // Amazon answers "OK" even when the device didn't switch — the failure is inside the reply. Check it, and
      // try the appliance id when the entity id is refused (some accounts only accept one of them).
      const failed = (r) => r && Array.isArray(r.errors) && r.errors.length && !(r.controlResponses || []).length;
      const act = async (params) => {
        const ids = this.ctlMode === 'raw' ? [ap.raw, ap.entityId] : [ap.entityId, ap.raw]; this.ctlFails = this.ctlFails || 0;
        let last;
        // what worked last time for THIS device goes first (0.7.115): one device whose cloud is slow must not push every
        // other device onto the slow voice path
        this.devPath = this.devPath || {}; const dp = this.devPath[ap.entityId] = this.devPath[ap.entityId] || { gql: 0, direct: 0 };
        if (dp.voice && Date.now() - dp.voice >= 30 * 60e3) { dp.voice = 0; dp.direct = 0; dp.gql = 0; }   // try the fast ways again
        if (dp.voice && Date.now() - dp.voice < 30 * 60e3 && this.voiceEcho()) { /* this device only answers by voice lately */ }
        else {
        // 1) The Alexa website's own way (GraphQL "setEndpointFeatures") — the instant path alexa.amazon.com uses.
        if (ap.gqlId && this.gqlCtl !== false && dp.gql < 2) {
          const feat = { turnOn: ['power', 'turnOn'], turnOff: ['power', 'turnOff'], setBrightness: ['brightness', 'setBrightness', { brightness: params.brightness }], lock: ['lock', 'lock'], unlock: ['lock', 'unlock'] }[params.action];
          if (feat) {
            const req = { endpointId: ap.gqlId, featureName: feat[0], featureOperationName: feat[1] }; if (feat[2]) req.payload = feat[2];
            const t0 = Date.now();
            try {
              const d = await Promise.race([this.graphql('mutation setFeatures($featureControlRequests: [FeatureControlRequest!]!) { setEndpointFeatures(setEndpointFeaturesInput: { featureControlRequests: $featureControlRequests }) { featureControlResponses { endpointId featureOperationName } errors { endpointId code } } }', { featureControlRequests: [req] }),
                new Promise((res, rej) => setTimeout(() => rej(new Error('timeout')), 6000))]);
              const r = d && d.setEndpointFeatures, err = r && r.errors && r.errors[0];
              console.log('[control]', ap.name, params.action, 'via Alexa website method →', err ? 'error ' + err.code : 'ok', (Date.now() - t0) + ' ms');
              if (!err && r) { this.gqlCtl = true; dp.gql = 0; dp.voice = 0; return r; }
              dp.gql++;   // NOT_FOUND etc. for this device: after two, skip the website way for it
            } catch (e) { console.log('[control]', ap.name, 'website method failed:', e.message); if (this.gqlCtl === undefined && /Cannot query field|Unknown (type|argument)/i.test(e.message)) this.gqlCtl = false; }
          }
        }
        if (dp.direct < 3) {
          for (const cid of ids) {
            if (!cid) continue;
            // Wait at most 3.5 s for Amazon's direct control; if it's slower, also say it to Alexa (whichever lands
            // first switches the device — both ask for the same state, so nothing flips twice).
            const r = await Promise.race([this.call('executeSmarthomeDeviceAction', [cid], params, 'APPLIANCE').catch((e) => ({ errors: [{ code: String(e.message || e) }] })),
              new Promise((res) => setTimeout(() => res({ errors: [{ code: 'TIMEOUT' }] }), 3500))]);
            console.log('[control]', ap.name, params.action, 'via', cid === ap.raw ? 'appliance id' : 'entity id', '→', JSON.stringify(r).slice(0, 300));
            if (!failed(r)) { this.ctlMode = cid === ap.raw ? 'raw' : 'entity'; this.ctlFails = 0; dp.direct = 0; dp.voice = 0; return r; }
            last = r.errors[0];
            if (last && last.code === 'TIMEOUT') break;
          }
          console.log('[control]', ap.name, JSON.stringify(params), 'direct control failed:', last && last.code, '— saying it to Alexa instead');
          if (++dp.direct >= 3) dp.voice = Date.now();      // this device keeps failing directly: go straight to voice for 30 min, then try again
        }
        }
        // Fallback that always works: say it to Alexa (typed, silently on the first Echo), like "turn on office light 4".
        const say = { turnOn: 'turn on ' + ap.name, turnOff: 'turn off ' + ap.name, lock: 'lock ' + ap.name, unlock: 'unlock ' + ap.name,
          setBrightness: 'set ' + ap.name + ' to ' + params.brightness + ' percent',
          setColorTemperature: 'set ' + ap.name + ' to ' + String(params.colorTemperatureName || 'white').replace(/_/g, ' '),
          setTargetTemperature: 'set ' + ap.name + ' to ' + (params.targetTemperature && params.targetTemperature.value) + ' degrees',
          setThermostatMode: 'set ' + ap.name + ' to ' + String(params.thermostatMode && params.thermostatMode.value || '').toLowerCase() }[params.action];
        const echo = this.voiceEcho();
        if (say && echo) { await this.call('sendSequenceCommand', echo.serial, 'textCommand', say); console.log('[control]', ap.name, '→ said to Alexa on', echo.name + ':', say); return { voice: true }; }
        this.held.delete(ap.entityId);
        const code = last && last.code || 'ERROR';
        throw new Error(code === 'ENDPOINT_UNREACHABLE' ? ap.name + ' isn’t responding' : ap.name + ': Amazon said ' + code.toLowerCase().replace(/_/g, ' '));
      };
      if ('level' in patch && patch.on !== false) await act({ action: 'setBrightness', brightness: patch.level });
      else if ('on' in patch) await act({ action: patch.on ? 'turnOn' : 'turnOff' });
      if (patch.kelvin) { const k = +patch.kelvin; await act({ action: 'setColorTemperature', colorTemperatureName: k < 2500 ? 'warm_white' : k < 3500 ? 'soft_white' : k < 4700 ? 'white' : k < 6000 ? 'daylight_white' : 'cool_white' }); }
      if ('locked' in patch) await act({ action: patch.locked ? 'lock' : 'unlock' });
      if ('target' in patch) await act({ action: 'setTargetTemperature', targetTemperature: { value: patch.target, scale: 'FAHRENHEIT' } });
      if ('low' in patch || 'high' in patch) await act({ action: 'setTargetTemperature', lowerSetTemperature: { value: patch.low != null ? patch.low : st.low, scale: 'FAHRENHEIT' }, upperSetTemperature: { value: patch.high != null ? patch.high : st.high, scale: 'FAHRENHEIT' } });
      if ('mode' in patch) await act({ action: 'setThermostatMode', thermostatMode: { value: String(patch.mode).toUpperCase() } });
      Object.assign(st, patch);
      return;
    }
    if (id.startsWith('echo:')) {
      const s = this.spk(id);
      if (!s) throw new Error('Unknown device');
      if ('volume' in patch) {   // only the newest volume is sent: slider moves while one is on its way replace each other instead of queueing up
        s.volume = patch.volume; s.volWant = patch.volume;
        if (!s.volBusy) {
          s.volBusy = true;
          try { let sent; do { sent = s.volWant; await this.call('sendSequenceCommand', s.serial, 'volume', sent); } while (s.volWant !== sent); }
          finally { s.volBusy = false; }
        }
      }
      if ('playing' in patch) { await this.call('sendCommand', s.serial, patch.playing ? 'play' : 'pause'); s.playing = patch.playing; }
      return;
    }
    // cameras etc: local only
  }

  // A push notification to the Alexa app on your phone — the same as a routine's "Send Alexa app notification".
  // The Echo used for typed commands and phone notifications: a real Echo, not a Fire tablet or a TV.
  voiceEcho() { const ok = this.speakers.filter((x) => x.online && x.type === 'echo'); return ok.find((x) => !/TABLET/i.test(x.family || '') && !/tablet|\bfire( hd)?\b|kindle/i.test(x.name || '')) || ok[0]; }
  async phone(text, title) {
    text = String(text || '').trim().slice(0, 250); if (!text) throw new Error('Nothing to send');
    const s = this.voiceEcho() || this.speakers[0];
    if (!s) throw new Error('No Echo device on your account');
    await this.call('sendSequenceCommand', s.serial, 'notification', { title: String(title || 'Valu Dash').slice(0, 60), text });
  }
  async announce(text, ids, mode) {
    const cmd = mode === 'speak' ? 'speak' : 'announcement';
    let sent = 0, failed = 0;
    // all at once (one slow or unsupported device used to hold up the rest), each given 12 seconds
    const one = (id) => { const s = this.spk(id); if (!s) { failed++; return Promise.resolve(); }
      return Promise.race([this.call('sendSequenceCommand', s.serial, cmd, text), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 12000))]).then(() => { sent++; }, () => { failed++; }); };
    // An announcement to several speakers goes to Amazon as ONE request listing them all — they speak together, at once,
    // instead of one request per speaker queueing up behind each other. Only if Amazon refuses that do they go one by one.
    const spks = ids.map((id) => this.spk(id)).filter(Boolean);
    if (cmd === 'announcement' && spks.length > 1) {
      const t0 = Date.now();
      try {
        await Promise.race([this.call('sendSequenceCommand', spks.map((x) => x.serial), cmd, text), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 12000))]);
        console.log('[announce] one request,', spks.length, 'speakers,', (Date.now() - t0) + ' ms');
        return { sent: spks.length, failed: ids.length - spks.length };
      } catch (e) { if (/timed out/.test(e.message)) return { sent: spks.length, failed: 0, slow: true }; console.log('[announce] together failed (' + e.message + ') — one by one'); }   // a slow answer may still have played: never say it twice
    }
    await Promise.all(ids.map(one));   // every speaker at the same moment
    return { sent, failed };
  }

  // Music from Spotify, Amazon Music, etc. on a speaker or a multi-room speaker group.
  // BETA: ask Amazon to make a multi-room music group. Amazon publishes no call for this — this uses the private one
  // behind the Alexa app's "Combine speakers", so it may be refused or change. Whatever Amazon says is passed back as is.
  async makeSpeakerGroup(name, serials) {
    name = String(name || '').trim().slice(0, 40); if (!name) throw new Error('Give the group a name');
    const mem = (serials || []).map((x) => this.speakers.find((s) => s.serial === String(x) && s.type === 'echo')).filter(Boolean);
    if (mem.length < 2) throw new Error('Pick at least two speakers');
    const a = this.alexa; if (!a || typeof a.httpsGet !== 'function') throw new Error('Amazon isn’t signed in');
    const before = (this.audioGroups || []).map((g) => g.serial);
    const body = { name, members: mem.map((s) => ({ dsn: s.serial, deviceType: s.dtype })) };
    let reply = null, err = null;
    await new Promise((res) => { const t = setTimeout(() => { err = 'Amazon didn’t answer'; res(); }, 25000);
      try { a.httpsGet('/api/wholeHomeAudio/v1/groups', (e, r) => { clearTimeout(t); if (e) err = String(e.message || e); else reply = r; res(); }, { method: 'POST', data: JSON.stringify(body) }); } catch (e) { clearTimeout(t); err = String(e.message || e); res(); } });
    await this.refresh().catch(() => {});
    const made = (this.audioGroups || []).find((g) => before.indexOf(g.serial) < 0 && g.name.toLowerCase() === name.toLowerCase()) || (this.audioGroups || []).find((g) => before.indexOf(g.serial) < 0);
    return { ok: !!made, group: made ? made.name : null, amazon: err || (reply ? JSON.stringify(reply).slice(0, 300) : 'no reply text'), speakers: mem.map((s) => s.name) };
  }
  musicTargets() { return { speakers: this.speakers.filter((s) => s.online && s.type === 'echo').map((s) => ({ id: s.serial, name: s.name })), groups: (this.audioGroups || []).map((g) => ({ id: g.serial, name: g.name })) }; }
  // ---------- Media: which music services are linked, what's playing where, and transport buttons ----------
  async musicProviders() {
    const r = await this.call('getMusicProviders').catch(() => null), list = Array.isArray(r) ? r : (r && (r.providers || r.entities)) || [];
    return list.map((p) => ({ id: p.id || p.providerId, name: p.displayName || p.name || p.id, linked: /AVAILABLE|ENABLED|LINKED/i.test(String(p.availability || p.state || 'AVAILABLE')) })).filter((p) => p.id);
  }
  // Playlists in the Amazon Music library, as Alexa itself lists them. Other services don't offer this through Alexa.
  async amazonPlaylists() {
    const sp = this.speakers.filter((x) => x.online && x.type === 'echo' && !/TABLET/.test(x.family || ''))[0] || this.speakers[0];
    if (!sp) throw new Error('No Echo speaker is online to ask');
    const r = await this.call('getPlaylists', sp.id);
    const src = (r && (r.playlists || r)) || {}, out = [];
    const add = (p) => { if (p && (p.title || p.name)) out.push({ id: String(p.playlistId || p.id || p.title || p.name), name: String(p.title || p.name), tracks: p.trackCount || p.count || null }); };
    if (Array.isArray(src)) src.forEach(add); else Object.keys(src).forEach((k) => { const v = src[k]; if (Array.isArray(v)) v.forEach(add); else add(v); });
    const seen = new Set(); return out.filter((p) => !seen.has(p.name) && seen.add(p.name)).slice(0, 200);
  }
  async nowPlaying() {
    const out = [], list = this.speakers.filter((x) => x.online && x.type === 'echo' && !/TABLET/.test(x.family || ''));
    await Promise.all(list.map(async (s) => {
      try {
        const r = await Promise.race([this.call('getPlayerInfo', s.serial), new Promise((res) => setTimeout(() => res(null), 6000))]), p = r && r.playerInfo;
        if (!p) return;
        // Echo Show and some music services leave "state" empty while playing — fall back to the media status, then to "it has a title"
        if (!p.state) { const m = await Promise.race([this.call('getMedia', s.serial).catch(() => null), new Promise((res) => setTimeout(() => res(null), 4000))]); if (m && m.currentState) p.state = m.currentState; else if (p.infoText && p.infoText.title) p.state = 'PLAYING'; }
        if (!p.state || p.state === 'IDLE') return;
        const it = p.infoText || {}, art = (p.mainArt && (p.mainArt.url || p.mainArt.fullUrl)) || '';
        out.push({ id: s.id, name: s.name, state: p.state, title: it.title || '', artist: it.subText1 || '', album: it.subText2 || '', art, provider: (p.provider && (p.provider.providerName || p.provider.providerDisplayName)) || '', volume: p.volume && p.volume.volume, progress: p.progress && p.progress.mediaProgress, length: p.progress && p.progress.mediaLength });
      } catch (e) { /* that speaker didn't answer */ }
    }));
    // speaker groups (Everywhere, Home Theater…) play as one — ask them too
    await Promise.all((this.audioGroups || []).map(async (g) => {
      try {
        const r = await Promise.race([this.call('getPlayerInfo', g.serial), new Promise((res) => setTimeout(() => res(null), 6000))]), p = r && r.playerInfo;
        if (p && !p.state && p.infoText && p.infoText.title) p.state = 'PLAYING';
        if (!p || !p.state || p.state === 'IDLE') return;
        const it = p.infoText || {}, art = (p.mainArt && (p.mainArt.url || p.mainArt.fullUrl)) || '';
        out.push({ id: 'echo:' + g.serial, name: g.name, group: true, state: p.state, title: it.title || '', artist: it.subText1 || '', album: it.subText2 || '', art, provider: (p.provider && (p.provider.providerName || p.provider.providerDisplayName)) || '', length: p.progress && p.progress.mediaLength, progress: p.progress && p.progress.mediaProgress, shuffle: !!(p.transport && p.transport.shuffle === 'SELECTED'), repeat: !!(p.transport && p.transport.repeat === 'SELECTED') });
      } catch (e) { /* that group didn't answer */ }
    }));
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  async mediaCmd(id, cmd, value) {
    const s = this.spk(id); if (!s) throw new Error('Unknown speaker');
    if (!['play', 'pause', 'next', 'previous', 'forward', 'rewind', 'shuffle', 'repeat'].includes(cmd)) throw new Error('Unknown button');
    if (cmd === 'shuffle' || cmd === 'repeat') await this.call('sendCommand', s.serial, cmd, !!value);
    else await this.call('sendCommand', s.serial, cmd);
  }
  async playMusic(target, provider, text) {
    text = String(text || '').trim().slice(0, 120); if (!text) throw new Error('Type a song, artist, album or playlist');
    const ok = ['SPOTIFY', 'AMAZON_MUSIC', 'APPLE_MUSIC', 'PANDORA', 'I_HEART_RADIO', 'TUNEIN', 'DEEZER', 'CLOUDPLAYER'];
    // SiriusXM (and anything else Alexa only takes by voice) is asked for in words, exactly as you would say it —
    // it used to fall through to Spotify here, which is why a channel number started a Spotify song.
    if (/^SIRIUS/i.test(String(provider))) {
      const all0 = this.musicTargets(), t0 = all0.speakers.concat(all0.groups).find((x) => x.id === target); if (!t0) throw new Error('Pick a speaker or group');
      const m = /^(?:ch(?:annel)?\.?\s*)?(\d{1,3})$/i.exec(text);
      return this.call('sendSequenceCommand', t0.id, 'textCommand', m ? 'play channel ' + m[1] + ' on Sirius XM' : 'play ' + text.replace(/\s+on\s+sirius\s*xm$/i, '') + ' on Sirius XM');
    }
    provider = ok.includes(String(provider)) ? String(provider) : 'SPOTIFY';
    const all = this.musicTargets(), t = all.speakers.concat(all.groups).find((x) => x.id === target);
    if (!t) throw new Error('Pick a speaker or group');
    try { await this.call('playMusicProvider', t.id, provider, text); }
    catch (e) { const nm = { SPOTIFY: 'Spotify', AMAZON_MUSIC: 'Amazon Music', APPLE_MUSIC: 'Apple Music', PANDORA: 'Pandora', I_HEART_RADIO: 'iHeartRadio', TUNEIN: 'TuneIn', DEEZER: 'Deezer', CLOUDPLAYER: 'Amazon Music' }[provider]; await this.call('sendSequenceCommand', t.id, 'textCommand', 'play ' + text + ' on ' + nm); }
  }
  async command(id, text) {
    const s = this.spk(id);
    if (!s) throw new Error('Unknown device');
    await this.call('sendSequenceCommand', s.serial, 'textCommand', text);
  }

  async runRoutine(id) {
    if (String(id).startsWith('sh:')) { const ap = this.appliances.find((a) => a.id === id); if (!ap) throw new Error('Unknown scene'); return this.call('executeSmarthomeDeviceAction', [ap.entityId], { action: 'turnOn' }, 'APPLIANCE'); }
    const r = this.routines.find((x) => x.id === id);
    if (!r) throw new Error('Unknown routine');
    const s = this.voiceEcho() || this.speakers[0];
    if (!s) throw new Error('No Echo device to run the routine on');
    await this.call('executeAutomationRoutine', s.serial, r.raw);
  }

  // ---------- Alexa lists (shopping, to-do and your own) ----------
  async lists() {
    const ls = await this.call('getLists');
    const nice = (n) => ({ SHOPPING_LIST: 'Shopping', SHOP: 'Shopping', TO_DO: 'To-do', TODO: 'To-do' })[String(n || '').toUpperCase()] || n || 'List';
    return (ls || []).map((l) => ({ id: l.listId || l.id, name: nice(l.name), count: l.totalActiveItemsCount })).filter((l) => l.id);
  }
  async listItems(id) {
    const items = await this.call('getListItems', String(id), {});
    return (items || []).map((i) => ({ id: i.id, text: i.value, done: !!i.completed, version: i.version, t: i.updatedDateTime || i.createdDateTime, created: i.createdDateTime || i.createdTime || null }));
  }
  async addListItem(id, text) {
    text = String(text || '').trim().slice(0, 200); if (!text) throw new Error('Type something to add');
    await this.call('addListItem', String(id), { value: text });
  }
  async setListItem(id, itemId, b) {
    const items = await this.listItems(id), it = items.find((x) => x.id === itemId);
    if (!it) throw new Error('That item changed on another device — refresh');
    const opt = { version: it.version, value: b.text != null ? String(b.text).slice(0, 200) : it.text };
    if (b.done != null) opt.completed = !!b.done;
    await this.call('updateListItem', String(id), itemId, opt);
  }
  async deleteListItem(id, itemId) {
    const items = await this.listItems(id), it = items.find((x) => x.id === itemId);
    if (!it) return;
    await this.call('deleteListItem', String(id), itemId, { version: it.version });
  }

  // ---------- Alexa reminders ----------
  async rawNotes() { const r = await this.call('getNotifications', false); return (r && r.notifications) || []; }
  async reminders() {
    const name = (sn) => (this.speakers.find((s) => s.serial === sn) || {}).name || '';
    return (await this.rawNotes()).filter((n) => n.type === 'Reminder' && n.status === 'ON').map((n) => ({
      id: n.id, text: n.reminderLabel || 'Reminder', t: n.alarmTime || 0,
      date: n.originalDate || '', time: String(n.originalTime || '').slice(0, 5),
      device: name(n.deviceSerialNumber), repeat: !!(n.recurringPattern || n.rRuleData)
    })).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  }
  async addReminder(b) {
    const text = String(b.text || '').trim().slice(0, 150); if (!text) throw new Error('Type what to be reminded about');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !/^\d{2}:\d{2}$/.test(b.time || '')) throw new Error('Pick a date and time');
    const s = this.speakers.find((x) => x.serial === b.device) || this.voiceEcho() || this.speakers[0];
    if (!s) throw new Error('No Echo device to remind on');
    const n = this.alexa.createNotificationObject(s.serial, 'Reminder', text, Date.now() + 60000, 'ON');
    if (!n) throw new Error('Alexa doesn’t know that device');
    n.originalDate = b.date; n.originalTime = b.time + ':00.000';
    if (+b.t > Date.now()) n.alarmTime = +b.t;
    await this.call('createNotification', n);
  }
  async deleteReminder(id) {
    const n = (await this.rawNotes()).find((x) => x.id === id);
    if (n) await this.call('deleteNotification', n);
  }

  async groups() {
    const r = await this.call('getSmarthomeGroups');
    const list = (r && (r.applianceGroups || r.groups || r.endpointGroups)) || (Array.isArray(r) ? r : []);
    // Amazon has changed this format several times, so match members by any id found anywhere in the group.
    const strings = (o, out, depth) => {
      if (depth > 6 || o == null) return out;
      if (typeof o === 'string') out.push(o);
      else if (Array.isArray(o)) o.forEach((x) => strings(x, out, depth + 1));
      else if (typeof o === 'object') Object.keys(o).forEach((k) => { if (!/name|description/i.test(k)) strings(o[k], out, depth + 1); });
      return out;
    };
    const keys = [];
    (this.appliances || []).forEach((a) => {
      const raw = a.id.replace(/^sh:/, '');
      [raw, a.entityId, a.endpointId, a.gqlId].filter((k) => k && String(k).length > 6).forEach((k) => keys.push([String(k), a.id]));
    });
    (this.speakers || []).forEach((sp) => { if (sp.serial) keys.push([String(sp.serial), sp.id]); });
    return list.map((g) => {
      const all = strings(g, [], 0), ids = new Set();
      all.forEach((str) => keys.forEach(([k, id]) => { if (str === k || str.includes(k)) ids.add(id); }));
      return { name: g.name || g.groupName || g.friendlyName || g.displayName, deviceIds: Array.from(ids) };
    }).filter((g) => g.name);
  }

  // Remove a smart-home device or scene from the Alexa account itself (what "Delete device" does in the Alexa app).
  // Leftovers from a skill you disabled come off this way.
  async removeAppliance(id) {
    const a = this.appliances.find((x) => x.id === id || 'sh:' + x.raw === id); if (!a) throw new Error('Alexa doesn’t list that any more');
    let lastErr = null;
    for (const key of [a.entityId, a.raw].filter((v, i, arr) => v && arr.indexOf(v) === i)) {
      try {
        await new Promise((res, rej) => this.alexa.deleteSmarthomeDevice(encodeURIComponent(key), (err, r) => (err && !/no body|empty|204/i.test(String(err.message || err)) ? rej(err) : res(r))));
        this.appliances = this.appliances.filter((x) => x !== a); this.emit('update'); return { ok: true, name: a.name };
      } catch (e) { lastErr = e; }
    }
    throw new Error('Alexa wouldn’t delete it (' + String((lastErr && lastErr.message) || lastErr).slice(0, 120) + ') — remove it in the Alexa app, or just hide it here');
  }
  routineList() {
    const hid = new Set(((this.store && this.store.config && this.store.config.hiddenRoutines) || []));
    return this.routines.filter((r) => !hid.has(r.id)).map((r) => ({ id: r.id, name: r.name, trigger: r.trigger, icon: r.icon }))
      .concat(this.appliances.filter((a) => a.type === 'scene' && !hid.has(a.id)).map((a) => ({ id: a.id, name: a.name, trigger: 'Alexa scene' + (a.maker ? ' · ' + a.maker : ''), icon: 'play' })));
  }
}

module.exports = AlexaService;
