// Apple Home (HomeKit) for Valu Dash cameras.
// Each camera is its own HomeKit accessory with its own setup code + QR, so Apple Home shows
// live video and snapshots from Valu Dash (no Scrypted/Homebridge needed). Ring doorbells ring in
// Apple Home; Ring motion and people found by Valu Dash AI show up as motion.
// Needs the hub on the home network directly (Docker "network_mode: host") so iPhones can find it.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dgram = require('dgram');
const { spawn } = require('child_process');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const RTSP = 'rtsp://127.0.0.1:' + (+process.env.G2R_RTSP_PORT || 47831) + '/';
const FIRST_PORT = +process.env.VALU_HOMEKIT_PORT || 47840;

let hap = null;
function loadHap() { if (!hap) hap = require('hap-nodejs'); return hap; }

function pinCode() {
  const bad = new Set(['00000000', '11111111', '22222222', '33333333', '44444444', '55555555', '66666666', '77777777', '88888888', '99999999', '12345678', '87654321']);
  let d; do { d = String(crypto.randomInt(0, 1e8)).padStart(8, '0'); } while (bad.has(d));
  return `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`;
}
const macId = () => crypto.randomBytes(6).toString('hex').toUpperCase().match(/../g).join(':');
const setupId = () => Array.from({ length: 4 }, () => '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'[crypto.randomInt(0, 36)]).join('');
function localAddress(family, target) {
  const fam = family === 'ipv6' ? 'IPv6' : 'IPv4';
  const list = [];
  Object.entries(os.networkInterfaces()).forEach(([name, addrs]) => (addrs || []).forEach((a) => { if (a.family === fam && !a.internal && !/^(docker|br-|veth|virbr)/.test(name)) list.push(a.address); }));
  if (target && fam === 'IPv4') { const pre = target.split('.').slice(0, 3).join('.'); const same = list.find((a) => a.startsWith(pre + '.')); if (same) return same; }
  return list[0] || (fam === 'IPv4' ? '127.0.0.1' : '::1');
}
function freeUdpPort() {
  return new Promise((resolve) => { const s = dgram.createSocket('udp4'); s.bind(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

class Delegate {
  constructor(svc, camId) { this.svc = svc; this.camId = camId; this.pending = new Map(); this.running = new Map(); }
  cam() { return this.svc.cams.all().find((c) => c.id === this.camId); }
  handleSnapshotRequest(req, cb) {
    this.svc.cams.snapshot(this.camId).then((r) => cb(undefined, r.buf), (e) => cb(e));
  }
  async prepareStream(req, cb) {
    try {
      const H = loadHap(), v = req.video;
      const ssrc = H.CameraController.generateSynchronisationSource();
      const local = await freeUdpPort();
      this.pending.set(req.sessionID, { address: req.targetAddress, port: v.port, local, ssrc, key: Buffer.concat([v.srtp_key, v.srtp_salt]).toString('base64') });
      cb(undefined, { address: localAddress(req.addressVersion, req.targetAddress), video: { port: local, ssrc, srtp_key: v.srtp_key, srtp_salt: v.srtp_salt } });
    } catch (e) { cb(e); }
  }
  handleStreamRequest(req, cb) {
    const H = loadHap(), T = H.StreamRequestTypes;
    if (req.type === T.START) {
      const s = this.pending.get(req.sessionID), cam = this.cam();
      if (!s || !cam) return cb(new Error('No session'));
      this.svc.cams.keepAlive(this.camId, 120);                         // wakes Ring's relay into go2rtc
      const v = req.video, prof = ['baseline', 'main', 'high'][v.profile] || 'main', lvl = ['3.1', '3.2', '4.0'][v.level] || '3.1';
      const args = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', RTSP + cam.stream,
        '-an', '-sn', '-dn', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', 'mpeg', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-profile:v', prof, '-level:v', lvl, '-r', String(v.fps), '-vf', `scale=${v.width}:${v.height}:force_original_aspect_ratio=decrease,pad=${v.width}:${v.height}:(ow-iw)/2:(oh-ih)/2`,
        '-b:v', v.max_bit_rate + 'k', '-maxrate', v.max_bit_rate + 'k', '-bufsize', 2 * v.max_bit_rate + 'k', '-g', String(v.fps * 2),
        '-payload_type', String(v.pt), '-ssrc', String(s.ssrc), '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', s.key,
        `srtp://${s.address}:${s.port}?rtcpport=${s.port}&localrtcpport=${s.local}&pkt_size=${v.mtu || 1378}`];
      // Ring's relay can take a few seconds to come up the first time.
      const start = (tries) => {
        const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = ''; p.stderr.on('data', (d) => { err = (err + d).slice(-800); });
        p.on('exit', (code) => {
          if (this.running.get(req.sessionID) !== p) return;
          this.running.delete(req.sessionID);
          if (code && tries > 0 && /404|not found|Connection refused|Invalid data/i.test(err)) setTimeout(() => { if (!this.stopped(req.sessionID)) { this.running.set(req.sessionID, null); start(tries - 1); } }, 2500);
          else if (code) this.svc.log('Apple Home stream for ' + cam.name + ' ended: ' + err.trim().split('\n').pop());
        });
        this.running.set(req.sessionID, p);
        const keep = setInterval(() => { if (!this.running.has(req.sessionID)) return clearInterval(keep); this.svc.cams.keepAlive(this.camId, 120); }, 60e3);
      };
      start(4);
      cb();
    } else if (req.type === T.RECONFIGURE) {
      cb();
    } else {
      this.stop(req.sessionID); cb();
    }
  }
  stopped(id) { return !this.pending.has(id); }
  stop(id) { const p = this.running.get(id); this.running.delete(id); this.pending.delete(id); if (p) try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }
  stopAll() { Array.from(this.running.keys()).forEach((id) => this.stop(id)); }
}

class HomeKitService {
  constructor(store, cams, ring, ai, opts) {
    this.store = store; this.cams = cams; this.ring = ring; this.ai = ai;
    this.dir = path.join(opts.dataDir, 'homekit');
    this.acc = new Map();          // camId -> { accessory, controller, delegate, motion, timer }
    this.lastLog = '';
    ring.on('event', (e) => /^(person|package)$/.test(e.kind) || this.onEvent(e.cam, e.kind === 'ding' ? 'ding' : 'motion'));
    ai.on('event', (e) => { if (e.group === 'person' || e.group === 'package') this.onEvent(e.cam, 'motion'); });
  }
  log(m) { this.lastLog = m; console.log('[homekit] ' + m); }
  get cfg() {
    const c = this.store.config.homekit = this.store.config.homekit || { enabled: false, cams: {} };
    c.cams = c.cams || {}; return c;
  }
  save() { this.store.saveConfig({ homekit: this.cfg }); }
  // Docker's default bridge network hides mDNS, so Apple Home couldn't find the cameras.
  networkOk() {
    const v4 = []; Object.entries(os.networkInterfaces()).forEach(([n, a]) => (a || []).forEach((x) => { if (x.family === 'IPv4' && !x.internal) v4.push(x.address); }));
    return v4.some((a) => !/^172\.(1[6-9]|2\d|3[01])\./.test(a));
  }
  start() {
    if (!this.cfg.enabled) return;
    try { loadHap().HAPStorage.setCustomStoragePath(this.dir); } catch (e) { this.log('HomeKit library missing: ' + e.message); return; }
    fs.mkdirSync(this.dir, { recursive: true });
    this.sync();
  }
  sync() {
    if (!this.cfg.enabled || !hap) return;
    const want = new Set(this.cams.all().filter((c) => this.cfg.cams[c.id] && this.cfg.cams[c.id].on).map((c) => c.id));
    want.forEach((id) => { if (!this.acc.has(id)) this.publish(id).catch((e) => this.log(e.message)); });
    this.acc.forEach((a, id) => { if (!want.has(id)) this.unpublish(id); });
  }
  nextPort() { const used = new Set(Object.values(this.cfg.cams).map((c) => c.port)); let p = FIRST_PORT; while (used.has(p)) p++; return p; }
  ensureIdentity(id) {
    const c = this.cfg.cams[id] = this.cfg.cams[id] || {};
    if (!c.pin) c.pin = pinCode(); if (!c.user) c.user = macId(); if (!c.setupID) c.setupID = setupId(); if (!c.port) c.port = this.nextPort();
    return c;
  }
  async publish(id) {
    const H = loadHap(), cam = this.cams.all().find((c) => c.id === id); if (!cam) return;
    const c = this.ensureIdentity(id); this.save();
    const accessory = new H.Accessory(cam.name, H.uuid.generate('valu-dash:camera:' + c.user));
    accessory.getService(H.Service.AccessoryInformation)
      .setCharacteristic(H.Characteristic.Manufacturer, 'Valu Dash')
      .setCharacteristic(H.Characteristic.Model, cam.kind === 'ring' ? 'Ring ' + (cam.doorbell ? 'Doorbell' : 'Camera') : 'Camera')
      .setCharacteristic(H.Characteristic.SerialNumber, c.user.replace(/:/g, ''))
      .setCharacteristic(H.Characteristic.FirmwareRevision, require('../package.json').version);
    const delegate = new Delegate(this, id);
    const options = {
      cameraStreamCount: 2, delegate,
      streamingOptions: {
        supportedCryptoSuites: [H.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: { codec: { profiles: [H.H264Profile.BASELINE, H.H264Profile.MAIN, H.H264Profile.HIGH], levels: [H.H264Level.LEVEL3_1, H.H264Level.LEVEL3_2, H.H264Level.LEVEL4_0] },
          resolutions: [[1920, 1080, 30], [1280, 720, 30], [1024, 576, 30], [640, 360, 30], [480, 270, 30], [320, 240, 15], [320, 180, 30]] }
      }
    };
    const controller = cam.doorbell ? new H.DoorbellController(options) : new H.CameraController(options);
    accessory.configureController(controller);
    const motion = accessory.addService(H.Service.MotionSensor, cam.name + ' Motion');
    await accessory.publish({ username: c.user, pincode: c.pin, port: c.port, setupID: c.setupID, category: cam.doorbell ? H.Categories.VIDEO_DOORBELL : H.Categories.IP_CAMERA, advertiser: H.MDNSAdvertiser.CIAO });
    this.acc.set(id, { accessory, controller, delegate, motion, timer: null });
    this.log(`${cam.name} is ready for Apple Home (code ${c.pin}, port ${c.port})`);
  }
  unpublish(id) {
    const a = this.acc.get(id); if (!a) return;
    this.acc.delete(id); a.delegate.stopAll(); clearTimeout(a.timer);
    try { a.accessory.unpublish(); } catch (e) { /* already */ }
  }
  onEvent(id, kind) {
    const a = this.acc.get(id); if (!a || !hap) return;
    try {
      if (kind === 'ding' && a.controller.ringDoorbell) a.controller.ringDoorbell();
      a.motion.updateCharacteristic(hap.Characteristic.MotionDetected, true);
      clearTimeout(a.timer); a.timer = setTimeout(() => a.motion.updateCharacteristic(hap.Characteristic.MotionDetected, false), 20e3);
    } catch (e) { /* ignore */ }
  }
  async setEnabled(on) {
    this.cfg.enabled = !!on; this.save();
    if (on) this.start(); else this.acc.forEach((a, id) => this.unpublish(id));
  }
  async setCamera(id, on) {
    if (!this.cams.all().some((c) => c.id === id)) throw new Error('Unknown camera');
    this.ensureIdentity(id).on = !!on; this.save();
    if (!this.cfg.enabled && on) { this.cfg.enabled = true; this.save(); this.start(); } else this.sync();
  }
  // Forget the pairing: Apple Home must add the camera again (new code).
  async reset(id) {
    this.unpublish(id);
    const old = this.cfg.cams[id];
    if (old && old.user) { try { fs.readdirSync(this.dir).filter((f) => f.includes(old.user.replace(/:/g, ''))).forEach((f) => fs.rmSync(path.join(this.dir, f), { force: true })); } catch (e) { /* none */ } }
    this.cfg.cams[id] = { on: old ? old.on : false, port: old && old.port }; this.ensureIdentity(id); this.save(); this.sync();
  }
  async info() {
    const QR = (() => { try { return require('qrcode'); } catch (e) { return null; } })();
    const list = await Promise.all(this.cams.all().map(async (cam) => {
      const c = this.cfg.cams[cam.id] || {}, a = this.acc.get(cam.id);
      let uri = '', qr = '', paired = false;
      if (a) {
        try { uri = a.accessory.setupURI(); } catch (e) { /* not ready */ }
        try { paired = !!(a.accessory._accessoryInfo && a.accessory._accessoryInfo.paired()); } catch (e) { /* unknown */ }
        if (uri && QR) qr = await QR.toString(uri, { type: 'svg', margin: 1, color: { dark: '#000000', light: '#ffffff' } });
      }
      return { id: cam.id, name: cam.name, doorbell: !!cam.doorbell, on: !!c.on, live: !!a, pin: c.pin || '', uri, qr, paired, port: c.port || 0 };
    }));
    return { enabled: !!this.cfg.enabled, networkOk: this.networkOk(), cameras: list, message: this.lastLog };
  }
  stop() { this.acc.forEach((a, id) => this.unpublish(id)); }
}

module.exports = HomeKitService;
