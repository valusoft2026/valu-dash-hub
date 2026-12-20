'use strict';
// Cameras for Valu Dash: the bundled go2rtc engine (live view, WebRTC + MSE, two-way audio for
// cameras that support it), Ring live sessions fed into it, other brands (RTSP/ONVIF, Eufy, Wyze,
// Reolink, Tapo/Kasa...), the 24/7 recorder with loop deletion, and the recording-drive picker.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const G2R_BIN = process.env.G2R_BIN || '/usr/local/bin/go2rtc';
const G2R_API_PORT = +process.env.G2R_API_PORT || 47830, G2R_RTSP_PORT = +process.env.G2R_RTSP_PORT || 47831;
const G2R_API = 'http://127.0.0.1:' + G2R_API_PORT;
const REPLAY_SLOTS = ['replay_1', 'replay_2', 'replay_3', 'replay_4', 'replay_5', 'replay_6'];   // 0.7.246: streams the hub sends instant replays into
const RTSP = 'rtsp://127.0.0.1:' + (+process.env.G2R_RTSP_PORT || 47831) + '/';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const RecIndex = require('./recindex');
// 0.7.204: a plain .zip (stored, not compressed — video doesn't get smaller) so a clip set downloads as one file
async function zipStore(files, out) {
  const zlib = require('zlib'), fh = fs.openSync(out + '.part', 'w'), cen = []; let off = 0, total = 0;
  const w = (buf) => { fs.writeSync(fh, buf); off += buf.length; };
  try {
    for (const f of files) {
      const name = Buffer.from(path.basename(f), 'utf8'), size = fs.statSync(f).size; total += size;
      if (total > 4e9) throw new Error('Clip set is over 4 GB — it is saved in the Clip sets folder, too big to zip');
      let crc = 0; await new Promise((ok, no) => { fs.createReadStream(f, { highWaterMark: 1 << 20 }).on('data', (d) => { crc = zlib.crc32(d, crc); }).on('end', ok).on('error', no); });
      const d = new Date(fs.statSync(f).mtimeMs), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)), dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate());
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8); lh.writeUInt16LE(dt, 10); lh.writeUInt16LE(dd, 12); lh.writeUInt32LE(crc >>> 0, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
      const at = off; w(lh); w(name);
      await new Promise((ok, no) => { fs.createReadStream(f, { highWaterMark: 1 << 20 }).on('data', (b) => w(b)).on('end', ok).on('error', no); });
      const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(dt, 12); ch.writeUInt16LE(dd, 14); ch.writeUInt32LE(crc >>> 0, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(at, 42);
      cen.push(Buffer.concat([ch, name]));
    }
    const cd = Buffer.concat(cen), at = off; w(cd);
    const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(cen.length, 8); e.writeUInt16LE(cen.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(at, 16); w(e);
  } finally { fs.closeSync(fh); }
  fs.renameSync(out + '.part', out);
}
const SEGMENT_SECONDS = 300;           // 5-minute files
const ALLOWED_URL = /^(rtsps?|rtmps?|https?|onvif|tapo|kasa|wyze|tuya|xiaomi|homekit|dvrip|isapi|vigi|doorbird):\/\//i;   // never exec:/ffmpeg: sources
const BRANDS = {
  rtsp: 'RTSP / ONVIF camera (any brand)', tapo: 'TP-Link Tapo', reolink: 'Reolink', amcrest: 'Amcrest', dahua: 'Dahua / Lorex / Imou', hikvision: 'Hikvision / Annke / EZVIZ',
  unifi: 'UniFi Protect', eufy: 'Eufy (RTSP models)', wyze: 'Wyze', tuya: 'Tuya / Smart Life', onvif: 'ONVIF camera', foscam: 'Foscam', axis: 'Axis', aqara: 'Aqara (RTSP models)', sv3c: 'SV3C / generic ONVIF Wi-Fi',
  scrypted: 'Scrypted rebroadcast', frigate: 'Frigate / go2rtc restream', other: 'Other stream address'
};

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'cam';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n) => String(n).padStart(2, '0');
const ymdOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
// Footage is filed so it's easy to find by hand in Finder/Explorer (0.7.111):
//   <Camera>/2026/12 December/Week 2 (Dec 06-12)/06 Sunday/13 (1 PM)/Garage 2026-12-06 13.05-13.10.ts
// Year → month → week (Sunday–Saturday, inside the month) → day → hour (never more than 24) → 5-minute pieces that
// start on the clock (13.00, 13.05 …) and carry the camera, the date and the minutes they cover in their name.
const MON3 = (m) => MONTHS[m - 1].slice(0, 3);
const weekFolder = (y, m, d) => {
  const first = new Date(y, m - 1, 1).getDay(), last = new Date(y, m, 0).getDate(), wd = new Date(y, m - 1, d).getDay();
  const n = Math.floor((d - 1 + first) / 7) + 1, a = Math.max(1, d - wd), b = Math.min(last, d + (6 - wd));
  return `Week ${n} (${MON3(m)} ${pad(a)}-${pad(b)})`;
};
const dayFolder = (ymd) => { const [y, m, d] = ymd.split('-').map(Number), w = new Date(y, m - 1, d).getDay(); return path.join(String(y), `${pad(m)} ${MONTHS[m - 1]}`, weekFolder(y, m, d), `${pad(d)} ${WDAYS[w]}`); };
const oldDayFolder = (ymd) => { const [y, m, d] = ymd.split('-').map(Number), w = new Date(y, m - 1, d).getDay(); return path.join(String(y), `${pad(m)} ${MONTHS[m - 1]}`, `${pad(d)} ${WDAYS[w]}`); };
const hourFolder = (h) => `${pad(h)} (${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'})`;
const hm = (d, sec) => pad(d.getHours()) + '.' + pad(d.getMinutes()) + (sec && d.getSeconds() ? '.' + pad(d.getSeconds()) : '');
// "Garage 2026-12-06 13.05-13.10.ts" (seconds only when a piece doesn't start on the minute)
const pieceName = (cam, t, end, ext) => { const a = new Date(t), b = new Date(end); return `${cam} ${ymdOf(t)} ${hm(a, true)}-${hm(b, false)}${ext}`; };
const PIECE_RE = /(\d{4})-(\d{2})-(\d{2}) (\d{2})\.(\d{2})(?:\.(\d{2}))?-(\d{2})\.(\d{2})\.(?:ts|mp4)$/;
const DAY_RE = /(\d{4})[\\/](\d{2})[^\\/]*[\\/](?:Week[^\\/]*[\\/])?(\d{2})[^\\/]*[\\/](?:clips[\\/]|events[\\/])?(\d{2})-(\d{2})-(\d{2})/;
const FLAT_RE = /(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/;
function timeOfPath(p) {
  const n = PIECE_RE.exec(p); if (n) return new Date(+n[1], +n[2] - 1, +n[3], +n[4], +n[5], +(n[6] || 0)).getTime();
  const m = DAY_RE.exec(p) || FLAT_RE.exec(p);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}
function endOfPath(p) {   // the end written in a piece's name (0 when the name has none)
  const n = PIECE_RE.exec(p); if (!n) return 0;
  const s = timeOfPath(p), d = new Date(s); let e = new Date(d.getFullYear(), d.getMonth(), d.getDate(), +n[7], +n[8], 0).getTime();
  if (e <= s) e += 864e5; return e;
}
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 60) || 'Camera';

class CameraService extends EventEmitter {
  constructor(store, ring, opts) {
    super();
    this.store = store;
    this.ring = ring;
    this.webrtcPort = opts.webrtcPort;
    this.dir = path.join(opts.dataDir, 'go2rtc');
    this.idx = new RecIndex(path.join(opts.dataDir, 'recindex.db'), { ffmpeg: FFMPEG });   // 0.7.176: index of every recorded file + thumbnail packs (recindex.js)
    setTimeout(() => this.reindex(), 25e3); setInterval(() => this.reindex(), 6 * 3600e3); setInterval(() => { const d = this.recDir(); if (d) this.idx.backfill(d, 6); }, 45e3);
    setInterval(() => { try { this.idx.backup(path.join(opts.dataDir, 'recindex.backup.db')); } catch (e) { /* */ } }, 24 * 3600e3);
    fs.mkdirSync(this.dir, { recursive: true });
    this.g2r = null; this.g2rWanted = false; this.engine = 'starting';
    this.live = new Map();       // ring camera id -> { session, until, starting }
    this.recs = new Map();       // camera id -> { proc, since, error }
    this.lanHost = '';
    setInterval(() => { this.sweep(); this.fileSegments(); }, 15e3);
    setTimeout(() => { try { this.migrateLayout(); } catch (e) { console.log('[cameras] re-filing old recordings:', e.message); } }, 20e3);
    setInterval(() => this.cleanup().catch(() => {}), 5 * 60e3);
    setInterval(() => { try { this.archiveSweep(); } catch (e) { /* */ } }, 3600e3);
    ring.on('event', (e) => this.onRingEvent(e));
    // 0.7.201: why footage is missing. Every recorder stop / start / stall is written down (data/recording-log.jsonl,
    // last 30 days), so the Recordings timeline can say what a gap was ("hub restarted", "camera stopped sending").
    this.recLogFile = path.join(opts.dataDir, 'recording-log.jsonl');
    try { const last = fs.readFileSync(this.recLogFile, 'utf8').trim().split('\n').slice(-1)[0]; this.recLogLast = last ? JSON.parse(last).t : 0; } catch (e) { this.recLogLast = 0; }
    this.recLog('*', 'hub', 'Hub started' + (this.recLogLast ? '' : ''));
    setInterval(() => this.recWatch(), 30e3);
    this.driveProbe(); setInterval(() => this.driveProbe(), 15e3);
    setTimeout(() => { const r = this.recDir(); if (r) fs.promises.rm(path.join(r, '.deleting'), { recursive: true, force: true }).catch(() => {}); }, 90e3);   // 0.7.244: finish deleting footage a restart interrupted
    setInterval(() => this.talkScan(), 60e3); setTimeout(() => this.talkScan(), 20e3);
    setInterval(() => this.recLogTrim(), 24 * 3600e3);
  }
  recLog(cam, ev, why) {
    const e = { t: Date.now(), cam, ev, why: String(why || '').slice(0, 200) };
    try { fs.appendFileSync(this.recLogFile, JSON.stringify(e) + '\n'); } catch (er) { /* */ }
    if (ev !== 'start') console.log('[rec] ' + (cam === '*' ? 'all cameras' : ((this.all().find((c) => c.id === cam) || {}).name || cam)) + ': ' + ev + ' — ' + e.why);
  }
  recLogTrim() {
    try { const old = Date.now() - 30 * 86400e3; const keep = fs.readFileSync(this.recLogFile, 'utf8').split('\n').filter((l) => { try { return JSON.parse(l).t > old; } catch (e) { return false; } }); fs.writeFileSync(this.recLogFile, keep.join('\n') + (keep.length ? '\n' : '')); } catch (e) { /* */ }
  }
  recLogRange(from, to, cam) {
    try { return fs.readFileSync(this.recLogFile, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter((e) => e && e.t >= from && e.t <= to && (!cam || e.cam === cam || e.cam === '*')); } catch (e) { return []; }
  }
  // A recorder can hang without quitting: the camera stops sending, the connection stays open, nothing is written.
  // Every 30 s: if a camera's newest file hasn't grown for 75 s, stop that recorder — it restarts on its own 8 s later.
  // 0.7.214: a camera that offers a talk-back channel over RTSP (Reolink and other ONVIF Profile T cameras list an
  // "audio, sendonly" track) can be talked through — remember it so the Talk button shows.
  async talkScan() {
    const seen = Object.assign({}, this.store.config.talkSeen || {}); let ch = false;
    for (const c of (this.cfg.custom || [])) {
      if (seen[c.id] || !/^rtsps?:/i.test(c.url || '')) continue;
      try {
        const r = await fetch(`${G2R_API}/api/streams?src=${encodeURIComponent(this.streamName(c.id))}`, { signal: AbortSignal.timeout(3000) });
        const j = await r.json();
        if (((j && j.producers) || []).some((p) => p && Array.isArray(p.medias) && p.medias.some((m) => /^audio,\s*sendonly/i.test(String(m))))) { seen[c.id] = true; ch = true; }
      } catch (e) { /* engine busy */ }
    }
    if (ch) { this.store.saveConfig({ talkSeen: seen }); this.emit('update'); }
  }
  recWatch() {
    if (this.driveOk !== true) return;   // 0.7.237: a hung network drive would freeze this check
    const now = Date.now();
    this.recs.forEach((r, id) => {
      if (!r.proc || !r.out || now - r.since < 90e3) return;
      // 0.7.234: on a network share (SMB/CIFS) a file's modified time doesn't move while it's being written, so every
      // recorder looked stalled and was restarted every 90 s. A recorder is alive when its newest file's time OR size changed.
      let newest = 0, sig = ''; try { fs.readdirSync(r.out).forEach((f) => { if (/\.ts$/.test(f)) { const st = fs.statSync(path.join(r.out, f)); if (st.mtimeMs > newest) newest = st.mtimeMs; sig += f + ':' + st.size + ';'; } }); } catch (e) { return; }
      if (sig !== r.sig) { r.sig = sig; r.alive = now; }
      if (newest && now - Math.max(newest, r.alive || 0) > 75e3) { r.stalled = true; this.recLog(id, 'stall', 'Camera stopped sending video — restarting its recorder'); try { r.proc.kill('SIGKILL'); } catch (e) { /* */ } }
    });
  }

  // ---------- configuration ----------
  get cfg() {
    const c = this.store.config.cams || {};
    return { custom: c.custom || [], settings: c.settings || {}, removed: c.removed || {}, recording: Object.assign({ path: '', days: 14, maxPercent: 95, maxGB: 0 }, c.recording || {}) };
  }
  save(patch) { this.store.saveConfig({ cams: Object.assign({}, this.store.config.cams || {}, patch) }); }
  streamName(id) { return slug(id.replace(':', '_')); }
  // The camera's smaller second stream, when its address follows a known pattern (0.7.132): Camera Wall tiles and room
  // headers use it — far lighter on Wi-Fi than a 2K main stream, so the picture keeps moving. Full-screen views keep the main one.
  subUrl(u) {
    u = String(u || '');
    // 0.7.155: ONVIF cameras (Tapo C211 added from "Find cameras"): the second profile is the small stream —
    // profile_1→profile_2, Profile_101→Profile_102, MainStream→SubStream. Checked at start; dropped if it gives no picture.
    if (/^onvif:/i.test(u)) {
      const m = u.match(/([?&]subtype=)([^&]*)/i);
      if (!m) { try { const x = new URL(u); if (x.port === '2020') return 'rtsp://' + (x.username ? x.username + (x.password ? ':' + x.password : '') + '@' : '') + x.hostname + ':554/stream2'; } catch (e) {} return null; }   // Tapo: ONVIF on 2020, RTSP stream2 on 554 with the same account
      const t = decodeURIComponent(m[2]);
      const sub = /main/i.test(t) ? t.replace(/main/i, (x) => x[0] === 'M' ? 'Sub' : 'sub') : /(\d*?)1$/.test(t) ? t.replace(/1$/, '2') : /01$/.test(t) ? t.replace(/01$/, '02') : null;
      return sub && sub !== t ? u.replace(m[0], m[1] + encodeURIComponent(sub)) : null;
    }
    if (!/^rtsps?:/i.test(u)) return null;
    const R = [[/\/stream1(\?.*)?$/i, '/stream2$1'],                                   // Tapo, many TP-Link
      [/h264Preview_(\d+)_main/i, 'h264Preview_$1_sub'], [/h265Preview_(\d+)_main/i, 'h264Preview_$1_sub'], [/\/Preview_(\d+)_main/i, '/Preview_$1_sub'],   // Reolink
      [/(Streaming\/Channels\/\d)01\b/i, '$102'],                                     // Hikvision
      [/([?&]subtype=)0\b/i, '$11']];                                                   // Dahua, Amcrest, Lorex
    for (const [re, to] of R) if (re.test(u)) return u.replace(re, to);
    return null;
  }

  all() {
    const s = this.cfg.settings;
    const gone = this.cfg.removed;   // 0.7.208: Ring cameras taken out of Valu Dash (Ring still lists them until the hub reconnects)
    const ring = this.ring.list().filter((c) => !gone[c.id]).map((c) => Object.assign(c, { kind: 'ring' }, s[c.id] && s[c.id].name ? { ringName: c.ringName || c.name, name: s[c.id].name } : {}));
    const custom = this.cfg.custom.map((c) => ({ id: c.id, name: c.name, brand: c.brand, kind: 'custom', battery: false, wired: true, online: true, talk: /^(tapo|kasa|onvif|wyze|tuya):/i.test(c.url) || !!(this.store.config.talkSeen || {})[c.id] }));
    return ring.concat(custom).map((c) => {
      const st = s[c.id] || {};
      const canRecord = !c.battery || !!st.wiredOverride || c.wired;
      const rec = this.recs.get(c.id);
      return Object.assign(c, {
        stream: this.streamName(c.id),
        streamSub: c.kind === 'custom' && !(this.subBad || {})[c.id] && this.subUrl((this.cfg.custom.find((x) => x.id === c.id) || {}).url) ? this.streamName(c.id) + '_sub' : null,
        record: !!st.record && canRecord, clips: !!st.clips, wiredOverride: !!st.wiredOverride, canRecord, detect: st.detect !== false,
        recording: !!(rec && rec.proc && !rec.error), recError: rec && rec.error || '', indoor: this.indoor(c.id, c.name)
      });
    });
  }

  setHost(h) {
    if (!h || h === this.lanHost || /^(localhost|127\.)/.test(h)) return;
    this.lanHost = h; this.reload();
  }

  writeConfig() {
    const host = process.env.VALU_IP || this.lanHost;
    const lines = [
      'log:', '  level: warn',
      'api:', '  listen: "127.0.0.1:' + G2R_API_PORT + '"', '  origin: "*"',
      'rtsp:', '  listen: "127.0.0.1:' + G2R_RTSP_PORT + '"',
      'srtp:', '  listen: ""', 'rtmp:', '  listen: ""',           // keep go2rtc off every other port (host networking)
      'webrtc:', `  listen: ":${this.webrtcPort}"`, '  candidates:'
    ];
    // Offer every real network address of this computer, so the browser can always reach live video directly
    // (WebRTC). Docker's own internal networks are left out.
    const ips = new Set(); if (host) ips.add(host);
    Object.values(require('os').networkInterfaces()).flat().forEach((n) => { if (n && n.family === 'IPv4' && !n.internal && !/^(172\.(1[7-9]|2\d|3[01])\.|169\.254\.)/.test(n.address)) ips.add(n.address); });
    ips.forEach((ip) => lines.push(`    - "${ip}:${this.webrtcPort}"`));
    lines.push(`    - "stun:${this.webrtcPort}"`, 'streams:');
    // Ring: with "fast live video" on, the camera engine talks to Ring directly over WebRTC (like Scrypted) —
    // smooth, low delay, no re-encoding. Otherwise Valu Dash relays the video into it.
    // The camera engine's own Ring connection is turned off: Ring now refuses it ("406"), so Valu Dash relays the video.
    const fast = {};
    // The extra AAC track lets Safari play the sound (Ring sends Opus, which Safari only plays over WebRTC).
    this.ring.list().forEach((c) => { const n = this.streamName(c.id); if (fast[c.id]) lines.push(`  ${n}:`, `    - ${JSON.stringify(fast[c.id])}`, `    - "ffmpeg:${n}#audio=aac"`); else lines.push(`  ${n}:`); });
    // 0.7.211: plain RTSP cameras (Reolink, Amcrest, Hikvision…) usually send AAC sound, which the browser's live
    // video (WebRTC) can't play — so they were silent. The engine adds an Opus copy of just the sound, only when a
    // viewer needs it (video untouched, recordings keep the original AAC).
    const op = (n, u) => /^rtsps?:/i.test(u) ? [`  ${n}:`, `    - ${JSON.stringify(u)}`, `    - "ffmpeg:${n}#audio=opus"`] : [`  ${n}: ${JSON.stringify(u)}`];
    this.cfg.custom.forEach((c) => { const n = this.streamName(c.id); lines.push(...op(n, c.url)); const su = this.subUrl(c.url); if (su) lines.push(...op(n + '_sub', su)); });
    REPLAY_SLOTS.forEach((n) => lines.push(`  ${n}:`));   // 0.7.246: empty streams the hub publishes instant replays into
    // 0.7.174: no re-encoded preview stream — the cameras' own small stream is used as it is (Daniel: no needless transcoding).
    // Wyze accounts: the camera engine needs the account to open each camera's encrypted local stream.
    const wz = this.store.config.wyze || {};
    if (Object.keys(wz).length) { lines.push('wyze:'); Object.keys(wz).forEach((em) => lines.push(`  ${JSON.stringify(em)}:`, `    api_id: ${JSON.stringify(wz[em].api_id)}`, `    api_key: ${JSON.stringify(wz[em].api_key)}`, `    password: ${JSON.stringify(wz[em].password)}`)); }
    // 0.7.157: keep every own camera's small stream connected all the time (go2rtc "preload"), so a screen that opens it
    // gets a picture at once instead of waiting for the camera to connect and send its next key frame. ~1 Mbit/s each.
    const pre = this.cfg.custom.filter((c) => this.subUrl(c.url)).map((c) => this.streamName(c.id) + '_sub');   // kept connected, always
    if (pre.length) { lines.push('preload:'); pre.forEach((n) => lines.push(`  ${n}: "video"`)); }
    fs.writeFileSync(path.join(this.dir, 'go2rtc.yaml'), lines.join('\n') + '\n');
  }

  writeConfigIfChanged() {
    const sig = this.ring.list().map((c) => c.id).join(',');
    if (sig !== this.ringSig) { const first = this.ringSig === undefined; this.ringSig = sig; if (!first && this.g2rWanted) this.reload(); }
  }

  // ---------- engine ----------
  start() {
    this.g2rWanted = true;
    if (!fs.existsSync(G2R_BIN)) { this.engine = 'missing'; this.emit('update'); return; }
    this.writeConfig();
    const p = spawn(G2R_BIN, ['-config', path.join(this.dir, 'go2rtc.yaml')], { stdio: ['ignore', 'inherit', 'inherit'] });
    this.g2r = p; this.engine = 'running'; this.emit('update');
    p.on('exit', () => {
      if (this.g2r === p) this.g2r = null;
      if (this.g2rWanted) { this.engine = 'restarting'; setTimeout(() => { if (!this.g2r && this.g2rWanted) this.start(); }, 3000); }
    });
    setTimeout(() => this.syncRecorders(), 2500);
    setTimeout(() => this.checkSubs(), 8000);
    clearInterval(this.mergeT); setTimeout(() => this.mergeShort(), 90e3); this.mergeT = setInterval(() => this.mergeShort(), 300e3);
    // 0.7.172: one slow answer at start used to switch a camera's small stream off until the next restart. Check again
    // after a minute and then every 3 minutes, so it comes back by itself.
    clearInterval(this.subT); setTimeout(() => this.checkSubs(), 25e3); setTimeout(() => this.checkSubs(), 60e3); this.subT = setInterval(() => this.checkSubs(), 180e3);
  }
  // Each small ("sub") stream must give a picture; if not, the screens use the main stream for that camera (no black tiles)
  async checkSubs() {
    this.subBad = this.subBad || {}; let changed = false;
    for (const c of this.cfg.custom) {
      if (!this.subUrl(c.url)) continue;
      let ok = false;
      for (let i = 0; i < 2 && !ok; i++) { try { const r = await fetch(`${G2R_API}/api/frame.jpeg?src=${encodeURIComponent(this.streamName(c.id) + '_sub')}`, { signal: AbortSignal.timeout(10000) }); ok = r.ok && (await r.arrayBuffer()).byteLength > 500; } catch (e) { ok = false; } }
      if (!!this.subBad[c.id] !== !ok) { this.subBad[c.id] = !ok; changed = true; console.log('[cameras] ' + c.name + ': small stream ' + (ok ? 'works' : 'gives no picture — using the main stream')); }
    }
    if (changed) this.emit('update');
  }
  // 0.7.244: one camera's address changed or was added — tell the running camera engine about just that camera (its API),
  // instead of restarting the engine, which reconnected every camera and restarted every recorder at once and could lock
  // up the hub for minutes. Falls back to a full restart if the engine doesn't take it.
  async hotUpdate(id) {
    this.writeConfig();   // so the change survives the next engine start
    const c = this.cfg.custom.find((x) => x.id === id);
    if (!c || !this.g2r) return this.reload();
    try {
      const n = this.streamName(id), su = this.subUrl(c.url);
      const src = (name, u) => (/^rtsps?:/i.test(u) ? [u, 'ffmpeg:' + name + '#audio=opus'] : [u]);
      const put = async (name, u) => {
        await fetch(G2R_API + '/api/streams?src=' + encodeURIComponent(name), { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
        if (!u) return;
        const q = src(name, u).map((x) => 'src=' + encodeURIComponent(x)).join('&');
        const r = await fetch(G2R_API + '/api/streams?name=' + encodeURIComponent(name) + '&' + q, { method: 'PUT', signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error('engine said ' + r.status);
      };
      await put(n, c.url); await put(n + '_sub', su);
      this.stopRecorder(id, 'Camera address changed'); this.stopLive(id);
      setTimeout(() => this.syncRecorders(), 2000); setTimeout(() => this.checkSubs(), 8000);
      this.emit('update'); return { hot: true };
    } catch (e) { console.log('[cameras] quick update failed, restarting the camera engine:', e.message); return this.reload(); }
  }
  reload() {
    clearTimeout(this.reloadT);
    this.reloadT = setTimeout(() => {
      this.recs.forEach((r, id) => this.stopRecorder(id, 'Camera engine restarted (camera settings changed)'));
      this.live.forEach((l, id) => this.stopLive(id));
      if (this.g2r) { const p = this.g2r; this.g2r = null; p.kill(); }
      this.start();
    }, 500);
  }

  // ---------- live view ----------
  async keepAlive(id, seconds) {
    const cam = this.all().find((c) => c.id === id);
    if (!cam) throw new Error('Unknown camera');
    if (cam.kind === 'ring' && !this.isFast(id)) {
      const l = this.live.get(id) || {};
      l.until = Math.max(l.until || 0, Date.now() + (seconds || 75) * 1000);
      this.live.set(id, l);
      // A camera Ring itself reports as offline (no power, no Wi-Fi): say so instead of calling it over and over.
      const rc = this.ring.list().find((c) => c.id === id);
      if (rc && rc.online === false) { l.error = 'This camera is offline — Ring can’t reach it (no power or no Wi-Fi).'; return { stream: cam.stream, ready: false, offline: true, error: l.error }; }
      if (l.blockedUntil > Date.now()) return { stream: cam.stream, ready: false, offline: true, error: l.error };
      this.ensureRing(id).catch((e) => { l.error = String(e && e.message || e); });
      const ready = await this.flowing(id);
      if (ready) { l.error = ''; l.tries = 0; }
      // Ring sometimes answers the call but never sends video. Hang up and call again instead of waiting forever.
      else if (l.session && l.startedAt && Date.now() - l.startedAt > 25000) {
        l.tries = (l.tries || 0) + 1; l.error = `Ring answered but sent no video — calling again (try ${l.tries + 1})`;
        console.log(`[live] ${cam.name}: no video 25 s after the call started — hanging up and calling again`);
        this.stopLive(id); this.ensureRing(id).catch((e) => { l.error = String(e && e.message || e); });
      } else if (l.starting && l.startingAt && Date.now() - l.startingAt > 40000) { l.starting = false; l.error = 'Ring didn’t answer — trying again'; }
      return { stream: cam.stream, ready, error: l.error || '' };
    }
    return { stream: cam.stream, ready: true };
  }
  isFast() { return false; }
  // Fast live video: sign in to Ring once more for the camera engine (its own session, so tokens never clash).
  async ringFastSignIn(b) {
    const r = await this.ring.videoSignIn(String(b.email || '').trim(), String(b.password || ''), b.code);
    if (r.needCode) return { needs2fa: true, prompt: r.prompt || 'Type the code Ring sent you' };
    const fast = {};
    this.ring.list().forEach((c) => { if (c.deviceId) fast[c.id] = 'ring:?' + new URLSearchParams({ refresh_token: r.token, camera_id: String(c.ringId), device_id: String(c.deviceId) }).toString(); });
    if (!Object.keys(fast).length) throw new Error('Signed in, but Ring didn’t list your cameras');
    this.recs.forEach((r2, id) => this.stopRecorder(id, 'Ring sign-in changed')); this.live.forEach((l, id) => this.stopLive(id));
    this.store.saveConfig({ ringFast: fast }); this.reload();
    return { ok: true, cameras: Object.keys(fast).length };
  }
  ringFastOff() { this.store.saveConfig({ ringFast: {} }); this.reload(); return { ok: true }; }
  // True once Ring video is arriving in the camera engine (the player fails with "unknown error" before that).
  async flowing(id) {
    try {
      const r = await fetch(`${G2R_API}/api/streams?src=${encodeURIComponent(this.streamName(id))}`, { signal: AbortSignal.timeout(3000) });
      const j = await r.json(), prods = (j && j.producers) || [];
      // Only a publisher that has actually announced its video counts — an empty entry does not.
      return prods.some((p) => p && Array.isArray(p.medias) && p.medias.some((m) => /^video/i.test(String(m))));
    } catch (e) { /* try the picture test below */ }
    // Second opinion: if the engine can hand over a picture from the stream, video is arriving.
    const l = this.live.get(id);
    if (!l || !l.session) return false;
    try { const f = await fetch(`${G2R_API}/api/frame.jpeg?src=${encodeURIComponent(this.streamName(id))}`, { signal: AbortSignal.timeout(2500) }); const fb = await f.arrayBuffer(); return f.ok && fb.byteLength > 500; } catch (e) { return false; }
  }
  wanted(id) {
    const l = this.live.get(id), cam = this.all().find((c) => c.id === id);
    return (l && l.until > Date.now()) || (cam && cam.record && !!this.recDir());
  }
  async ensureRing(id) {
    const l = this.live.get(id) || {}; this.live.set(id, l);
    if (l.session || l.starting) return;
    if (l.blockedUntil > Date.now()) return;
    const rc0 = this.ring.list().find((c) => c.id === id);
    if (rc0 && rc0.online === false) { l.error = 'This camera is offline — Ring can’t reach it (no power or no Wi-Fi).'; return; }
    l.starting = true; l.startingAt = Date.now(); l.error = '';
    const name = (this.all().find((c) => c.id === id) || {}).name || id;
    console.log(`[live] ${name}: asking Ring for live video`);
    try {
      const s = await this.ring.stream(id, RTSP + this.streamName(id));
      l.session = s; l.startedAt = Date.now();
      console.log(`[live] ${name}: Ring call started, sending video to the camera engine`);
      setTimeout(() => { if (l.session === s) this.flowing(id).then((ok) => console.log(`[live] ${name}: video ${ok ? 'is arriving' : 'NOT arriving after 15 s'}`)); }, 15000);
      s.onCallEnded.subscribe(() => {
        console.log(`[live] ${name}: Ring call ended`);
        if (l.session === s) l.session = null;
        // A call Ring drops within 45 s means it never reached the camera ("Timeout waiting for camera connection").
        // After two of those in a row, stop hammering Ring: wait 2 minutes, and tell the screen why.
        if (Date.now() - l.startedAt < 45000) l.quick = (l.quick || 0) + 1; else l.quick = 0;
        if (l.quick >= 2) {
          l.quick = 0; l.blockedUntil = Date.now() + 120000;
          l.error = 'Ring can’t reach this camera — it looks off, asleep or out of Wi-Fi. Trying again in 2 minutes.';
          console.log(`[live] ${name}: Ring could not reach the camera twice — pausing 2 minutes`);
          setTimeout(() => { if (this.wanted(id)) this.ensureRing(id).catch(() => {}); }, 121000);
          return;
        }
        if (this.wanted(id)) setTimeout(() => this.ensureRing(id).catch(() => {}), 2000);   // Ring ends calls every ~10 min
      });
    } catch (e) { console.log(`[live] ${name}: failed — ${e && e.message || e}`); throw e; } finally { l.starting = false; }
  }
  stopLive(id) { const l = this.live.get(id); if (l && l.session) { try { l.session.stop(); } catch (e) { /* ignore */ } l.session = null; } }
  sweep() { this.live.forEach((l, id) => { if (!this.wanted(id)) this.stopLive(id); }); }

  async snapshot(id) {
    const cam = this.all().find((c) => c.id === id);
    if (!cam) throw new Error('Unknown camera');
    if (cam.kind === 'ring') {
      // While live video is running, take the picture from it — newer, and no extra request to Ring.
      if (this.live.get(id) && this.live.get(id).session) {
        try { const r = await fetch(`${G2R_API}/api/frame.jpeg?src=${encodeURIComponent(this.streamName(id))}`, { signal: AbortSignal.timeout(5000) }); const rb = Buffer.from(await r.arrayBuffer()); if (r.ok) return { type: 'image/jpeg', buf: rb }; } catch (e) { /* fall back to Ring */ }
      }
      return { type: 'image/jpeg', buf: await this.ring.snapshot(id) };
    }
    // 0.7.172: never a black tile. Take the picture from the small stream when it works (kept connected, answers in under
    // a second), else the main stream; and when the camera is slow or drops for a moment, hand out the last good picture.
    this.lastPic = this.lastPic || new Map(); this.picJob = this.picJob || new Map();
    const old = this.lastPic.get(id), grab = async (src) => {
      const r = await fetch(`${G2R_API}/api/frame.jpeg?src=${encodeURIComponent(src)}`, { signal: AbortSignal.timeout(15000) });
      const buf = Buffer.from(await r.arrayBuffer());
      if (!r.ok || buf.length < 500) throw new Error('Camera did not answer');
      this.lastPic.set(id, { buf, t: Date.now() }); return buf;
    };
    // one fetch per camera at a time; it keeps going in the background after we answer with the last good picture
    let job = this.picJob.get(id);
    if (!job) { job = [cam.streamLive, cam.streamSub, cam.stream].filter(Boolean).reduce((pr, src) => pr.catch(() => grab(src)), Promise.reject(new Error('start'))).finally(() => this.picJob.delete(id)); this.picJob.set(id, job); job.catch(() => {}); }
    const fresh = old && Date.now() - old.t < 30 * 60e3;
    if (!fresh) return { type: 'image/jpeg', buf: await job };
    const got = await Promise.race([job.catch(() => null), new Promise((ok) => setTimeout(() => ok(null), 2500))]);
    return got ? { type: 'image/jpeg', buf: got } : { type: 'image/jpeg', buf: old.buf, stale: old.t };
  }

  // ---------- camera accounts and discovery (through the camera engine, the way Home Assistant does it) ----------
  // The engine answers with a list of sources; accept either spelling of its field names.
  async g2rSources(pathAndQuery, opts) {
    let r; try { r = await fetch(G2R_API + pathAndQuery, Object.assign({ signal: AbortSignal.timeout(30000) }, opts || {})); }
    catch (e) { throw new Error('The camera engine isn’t running yet — give it a few seconds and try again'); }
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { /* plain text */ }
    if (!r.ok) { const m = (j && (j.error || j.message || j.Message)) || text || ('error ' + r.status); const er = new Error(String(m).trim().slice(0, 200)); er.status = r.status; throw er; }
    const arr = Array.isArray(j) ? j : (j && (j.sources || j.Sources)) || [];
    return arr.map((x) => (typeof x === 'string' ? { name: x, url: '', info: '' } : { name: String(x.name || x.Name || ''), url: String(x.url || x.URL || ''), info: String(x.info || x.Info || '') }));
  }
  has(url) { return this.cfg.custom.some((c) => c.url === url); }
  mark(list) { return list.filter((x) => x.url).map((x) => Object.assign(x, { added: this.has(x.url) })); }
  // Wyze: needs the account plus a free API key from Wyze's developer page.
  async wyzeSignIn(b) {
    const email = String(b.email || '').trim(), password = String(b.password || ''), api_id = String(b.apiId || '').trim(), api_key = String(b.apiKey || '').trim();
    if (!email || !password || !api_id || !api_key) throw new Error('Fill in your Wyze email, password, API ID and API key');
    try { await this.g2rSources('/api/wyze', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email, password, api_id, api_key }).toString() }); }
    catch (e) { if (e.status === 401) throw new Error('Wyze didn’t accept that sign-in: ' + e.message); if (e.status === 404) throw new Error('This hub’s camera engine is too old for Wyze. Rebuild the hub (the update command) so it downloads the current one.'); throw e; }
    const wz = Object.assign({}, this.store.config.wyze || {}); wz[email] = { api_id, api_key, password }; this.store.saveConfig({ wyze: wz });
    return { email, cameras: await this.wyzeList(email) };
  }
  async wyzeList(email) { return this.mark(await this.g2rSources('/api/wyze?id=' + encodeURIComponent(email))).map((x) => Object.assign(x, { brand: 'wyze' })); }
  wyzeAccounts() { return Object.keys(this.store.config.wyze || {}); }
  wyzeSignOut(email) { const wz = Object.assign({}, this.store.config.wyze || {}); delete wz[email]; this.store.saveConfig({ wyze: wz }); this.reload(); return { ok: true }; }
  // Tuya / Smart Life: the account lists its cameras; nothing is stored except the cameras you add.
  async tuyaList(b) {
    const email = String(b.email || '').trim(), password = String(b.password || ''), region = String(b.region || 'protect-us.ismartlife.me');
    if (!email || !password) throw new Error('Enter your Smart Life / Tuya email and password');
    if (!/^protect(-[a-z]{2})?\.ismartlife\.me$/.test(region)) throw new Error('Pick a region');
    try { return this.mark(await this.g2rSources('/api/tuya?' + new URLSearchParams({ region, email, password }).toString())).map((x) => Object.assign(x, { brand: 'tuya' })); }
    catch (e) { if (e.status === 404) throw new Error('Signed in, but that account has no cameras (or this is the wrong region)'); throw e; }
  }
  // Cameras that announce themselves on the network (ONVIF). Only works when the hub can hear the local network.
  async onvifFind() {   // cameras already added (same address) come back marked, so they aren't offered again (0.7.132)
    const hostOf = (u) => { try { return new URL(String(u)).hostname; } catch (e) { return ''; } };
    const mine = {}; this.cfg.custom.forEach((c) => { const h = hostOf(c.url); if (h && !mine[h]) mine[h] = c.name; });
    const L = (await this.g2rSources('/api/onvif')).filter((x) => x.url).map((x) => {
      const w = String(x.info || '').trim().split(/\s+/).filter((v, i, a) => v && a.indexOf(v) === i).join(' ') || x.name;   // "C211 C211" → "C211"
      const h = hostOf(x.url) || String(x.name).split(':')[0];
      return { name: w, host: x.name, url: x.url, added: mine[h] || null };
    });
    L.forEach((c) => { if (L.filter((o) => o.name === c.name).length > 1) c.name += ' · ' + String(c.host).split(':')[0].split('.').pop(); });   // two C211s → "C211 · 44", "C211 · 45"
    return L;
  }
  async onvifStreams(b) {
    let u; try { u = new URL(String(b.url || '')); } catch (e) { throw new Error('That camera address isn’t valid'); }
    if (u.protocol !== 'onvif:') throw new Error('That isn’t an ONVIF camera address');
    u.username = encodeURIComponent(String(b.user || '')); u.password = encodeURIComponent(String(b.password || ''));
    // Some cameras answer ONVIF badly (Tapo C211: "400 Bad Request"). Then try their usual RTSP addresses directly (0.7.120).
    let onvifErr = null;
    const list = await this.g2rSources('/api/onvif?src=' + encodeURIComponent(u.toString())).catch((e) => { onvifErr = e; return null; });
    if (!list || !list.length) {
      const direct = await this.rtspGuess(u.hostname, u.port, String(b.user || ''), String(b.password || '')).catch((e) => { throw new Error(e.message); });
      if (direct.length) return this.mark(direct).map((x) => Object.assign(x, { brand: 'rtsp' }));
      const e = onvifErr || new Error('The camera listed no streams');
      throw new Error(/401|auth|Unauthorized/i.test(e.message) ? 'The camera didn’t accept that user name and password' : 'The camera didn’t answer: ' + e.message);
    }
    return this.mark(list.filter((x) => !/[?&]snapshot/.test(x.url))).map((x) => Object.assign(x, { brand: 'onvif' }));
  }
  // Try a camera's usual RTSP paths with ffprobe; return the ones that play (main first). Wrong password → a clear error.
  async rtspGuess(host, port, user, pass) {
    const P = String(port) === '2020' ? ['/stream1', '/stream2'] : String(port) === '8000' ? ['/h264Preview_01_main', '/h264Preview_01_sub'] :
      ['/stream1', '/stream2', '/h264Preview_01_main', '/Streaming/Channels/101', '/cam/realmonitor?channel=1&subtype=0', '/live/ch00_0', '/live'];
    const auth = user ? encodeURIComponent(user) + ':' + encodeURIComponent(pass) + '@' : '', out = []; let denied = false;
    for (const pth of P) {
      const url = 'rtsp://' + auth + host + ':554' + pth;
      const r = await new Promise((ok) => {
        let err = ''; const p = spawn(process.env.FFPROBE || FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '6000000', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', url]);
        let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { err += d; });
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 9000);
        p.on('close', () => { clearTimeout(t); try { const v = (JSON.parse(o).streams || [])[0]; ok(v ? { v } : { err }); } catch (e) { ok({ err }); } });
        p.on('error', () => { clearTimeout(t); ok({ err: 'ffprobe missing' }); });
      });
      if (r.v) out.push({ url, name: (out.length ? 'sub' : 'main') + ' · ' + (r.v.width ? r.v.width + '×' + r.v.height : '') + ' ' + String(r.v.codec_name || '').toUpperCase(), info: pth });
      else if (/401|Unauthorized/i.test(r.err)) denied = true;
      if (out.length >= 2) break;
    }
    if (!out.length && denied) throw new Error('The camera didn’t accept that user name and password (Tapo: use the Camera Account from the Tapo app, not your TP-Link sign-in)');
    return out;
  }
  // Add several picked cameras in one go.
  addMany(list, noReload) {
    const out = []; (Array.isArray(list) ? list : []).slice(0, 40).forEach((c) => { if (c && c.url && !this.has(String(c.url))) out.push(this.add({ name: c.name, url: c.url, brand: c.brand }, true)); });
    if (out.length && !noReload) this.reload(); return { added: out.length, ids: out.map((x) => x.id) };
  }

  // ---------- other brands ----------
  add(b, quiet) {
    const name = String(b.name || '').trim().slice(0, 60), url = String(b.url || '').trim();
    if (!name) throw new Error('Give the camera a name');
    if (!ALLOWED_URL.test(url)) throw new Error('Use a camera address starting with rtsp://, rtsps://, http(s)://, onvif://, tapo:// or kasa://');
    const custom = this.cfg.custom;
    if (custom.some((c) => c.url === url)) throw new Error('That camera is already added' + (custom.find((c) => c.url === url).name ? ' as “' + custom.find((c) => c.url === url).name + '”' : ''));
    let id = 'cam:' + slug(name), n = 2;
    while (custom.some((c) => c.id === id) || this.ring.list().some((c) => c.id === id)) id = 'cam:' + slug(name) + '_' + n++;
    custom.push({ id, name, url, brand: BRANDS[b.brand] ? b.brand : 'other' });
    this.save({ custom }); if (!quiet) this.reload();
    return { id };
  }
  // 0.7.223: change an added camera's address, port, user name or password without removing it (its id, name,
  // room, recordings and settings stay). The password is never sent back; an empty one keeps the old one.
  connInfo(id) {
    const c = (this.cfg.custom || []).find((x) => x.id === id); if (!c) throw new Error('Only cameras you added have an address to change');
    let u; try { u = new URL(c.url); } catch (e) { return { id, scheme: '', host: '', port: '', user: '', hasPass: false, path: '', raw: true }; }
    const scheme = u.protocol.replace(':', '').toLowerCase(), tapo = scheme === 'tapo' && !u.password;
    return { id, scheme, host: u.hostname, port: u.port || '', user: tapo ? '' : decodeURIComponent(u.username || ''), hasPass: !!(tapo ? u.username : u.password), path: u.pathname + u.search, noUser: scheme === 'tapo' };
  }
  setConn(id, b) {
    const custom = this.cfg.custom, c = custom.find((x) => x.id === id); if (!c) throw new Error('Only cameras you added have an address to change');
    let u; try { u = new URL(c.url); } catch (e) { throw new Error('This camera’s address can’t be edited here — remove it and add it again'); }
    const scheme = u.protocol.replace(':', '').toLowerCase(), tapo = scheme === 'tapo' && !u.password;
    const host = String(b.host == null ? u.hostname : b.host).trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.\-\[\]:]+$/i.test(host)) throw new Error('Type the camera’s IP address, like 192.168.1.50');
    const port = String(b.port == null ? u.port : b.port).trim();
    if (port && !(/^\d{1,5}$/.test(port) && +port > 0 && +port < 65536)) throw new Error('The port is a number, like 554');
    const oldUser = tapo ? '' : decodeURIComponent(u.username || ''), oldPass = decodeURIComponent((tapo ? u.username : u.password) || '');
    const user = b.user == null ? oldUser : String(b.user).trim(), pass = b.password ? String(b.password) : oldPass;
    const n = new URL(c.url); n.hostname = host; n.port = port;
    if (scheme === 'tapo') { n.username = encodeURIComponent(pass); n.password = ''; }
    else { n.username = encodeURIComponent(user); n.password = user || pass ? encodeURIComponent(pass) : ''; }
    const url = n.toString();
    if (!ALLOWED_URL.test(url)) throw new Error('That camera address isn’t valid');
    if (url === c.url) return { ok: true, same: true };
    if (custom.some((x) => x.id !== id && x.url === url)) throw new Error('Another camera already uses that address');
    c.url = url; this.save({ custom });
    if (this.subBad) delete this.subBad[id];
    const k = this.store.config.onvifDoorbell; if (k && k[id]) { delete k[id]; this.store.saveConfig({ onvifDoorbell: k }); }
    this.hotUpdate(id).catch(() => this.reload()); this.emit('update'); return { ok: true };
  }
  // after a change: does the camera give a picture now? (go2rtc restarts first)
  async connTest(id) {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, i ? 3000 : 3000));
      try { const r = await fetch(`${G2R_API}/api/frame.jpeg?src=${encodeURIComponent(this.streamName(id))}`, { signal: AbortSignal.timeout(12000) }); if (r.ok && (await r.arrayBuffer()).byteLength > 500) return { picture: true }; } catch (e) { /* not yet */ }
    }
    return { picture: false };
  }
  // 0.7.208: any camera can be removed — an added one is deleted, a Ring one is hidden from Valu Dash (bring it back
  // with restore). Its footage stays unless the person chose to delete it (wipe runs first, from the route).
  remove(id) {
    const cam = this.all().find((c) => c.id === id);
    if (this.recs.has(id)) this.stopRecorder(id, 'Camera removed');
    if (/^ring:/.test(id)) { const removed = Object.assign({}, this.cfg.removed); const rc = (this.ring.cameras || []).find((x) => 'ring:' + x.id === id); removed[id] = { name: (cam && cam.name) || ((this.cfg.settings[id] || {}).name) || (rc && rc.name) || 'Ring camera', at: Date.now() }; this.save({ removed }); }
    else this.save({ custom: this.cfg.custom.filter((c) => c.id !== id) });
    const settings = this.cfg.settings; if (!/^ring:/.test(id)) { delete settings[id]; this.save({ settings }); }   // a Ring camera keeps its settings for when it comes back
    this.reload();
  }
  indoor(id, name) {
    const st = (this.cfg.settings || {})[id] || {}; if (st.indoor === true || st.indoor === false) return st.indoor;
    if (name == null) { const c = this.ring.list().concat(this.cfg.custom).find((x) => x.id === id); name = (st.name) || (c && c.name) || ''; }   // never via all() (all() asks this)
    const n = String(name).toLowerCase();
    if (/garage|drive|yard|porch|front|back|outside|outdoor|patio|deck|street|door/.test(n)) return false;
    return /office|kitchen|living|family|bed ?room|upstairs|downstairs|basement|loft|hall|den|dining|nursery|play ?room|indoor|inside|laundry|study/.test(n);
  }
  restore(id) { const removed = Object.assign({}, this.cfg.removed); delete removed[id]; this.save({ removed }); this.reload(); }
  removedList() { const r = this.cfg.removed; return Object.keys(r).map((id) => { let name = r[id].name; if (!name || name === id) { const rc = (this.ring.cameras || []).find((x) => 'ring:' + x.id === id); name = ((this.cfg.settings[id] || {}).name) || (rc && rc.name) || 'Ring camera'; } return { id, name, at: r[id].at }; }); }
  // One name everywhere: the Camera Wall, room headers, recordings, search, alerts. The recordings folder moves with it.
  // the recordings folder of a camera: its name, or the folder it kept when the NAS wouldn't let it move (0.7.194)
  fold(c) { if (!c) return ''; const st = (this.cfg.settings || {})[c.id] || {}, cu = (this.cfg.custom || []).find((x) => x.id === c.id) || {}; return cu.folder || st.folder || safeName(c.name); }
  async rename(id, name) {
    name = String(name || '').trim().slice(0, 60); if (!name) throw new Error('Type a name');
    const cam = this.all().find((c) => c.id === id); if (!cam) throw new Error('Unknown camera');
    const dir = this.recDir(), oldF = this.fold(cam), from = dir && path.join(dir, oldF), to = dir && path.join(dir, safeName(name));
    let folder = null, kept = '';
    if (from && to && from !== to && fs.existsSync(from)) {
      if (fs.existsSync(to)) throw new Error('Another camera already has recordings named “' + name + '”');
      // 0.7.194: the recorder keeps files open in that folder, and a NAS (CIFS) won't rename a folder with open files
      // ("EACCES: permission denied"). Stop this camera's recorder, then move; if the NAS still refuses, the camera is
      // renamed anyway and keeps recording into its old folder, so no footage is split or lost.
      const was = this.recs.has(id); if (was) this.stopRecorder(id, 'Camera renamed');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let err = null;
      for (let i = 0; i < 4; i++) { await wait(i ? 1000 : 1500); try { fs.renameSync(from, to); err = null; break; } catch (e) { err = e; } }
      if (err) { folder = oldF; kept = oldF; console.log('[cameras] couldn’t move', from, '→', to, '(' + err.code + ') — keeping the old folder for', name); }
      else { try { this.idx.removeCam(oldF); } catch (e) { /* reindex fills it */ } setTimeout(() => { try { this.reindex(); } catch (e) { /* */ } }, 3000); }
    }
    const custom = this.cfg.custom, c = custom.find((x) => x.id === id);
    if (c) { c.name = name; if (folder) c.folder = folder; else delete c.folder; this.save({ custom }); }
    else { const settings = this.cfg.settings; settings[id] = Object.assign({}, settings[id], { name }); if (folder) settings[id].folder = folder; else delete settings[id].folder; this.save({ settings }); }
    this.syncRecorders(); this.emit('update'); return { ok: true, name, folder: kept || undefined };
  }
  setCamera(id, patch) {
    const settings = this.cfg.settings, cur = settings[id] || {};
    ['record', 'clips', 'wiredOverride', 'detect', 'indoor'].forEach((k) => { if (k in patch) cur[k] = !!patch[k]; });
    settings[id] = cur; this.save({ settings });
    this.syncRecorders(); this.emit('update');
  }

  // ---------- recording drive ----------
  drives() {
    let mounts = [];
    try { mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map((l) => l.split(' ')); } catch (e) { /* not Linux */ }
    const seen = new Set(), out = [];
    mounts.forEach(([dev, mp, type]) => {
      if (!mp) return;
      mp = mp.replace(/\\040/g, ' ');
      if (!/^\/(media|mnt|recordings)(\/|$)/.test(mp) || /^(tmpfs|overlay|proc|sysfs|autofs|fuse\.gvfsd-fuse|squashfs|iso9660|udf|ramfs|devtmpfs|fuse\.rclone)$/.test(type) || seen.has(mp)) return;
      seen.add(mp);
      let total = 0, free = 0;
      try { const s = fs.statfsSync(mp); total = s.blocks * s.bsize; free = s.bavail * s.bsize; } catch (e) { return; }
      if (total < 2e9) return;                         // skip tiny/system mounts
      const network = /^(cifs|smb3|nfs|nfs4|fuse\.sshfs|9p)$/.test(type);
      out.push({
        path: mp, label: path.basename(mp) || mp, type, device: dev, total, free, network,
        warn: network ? 'Network drive — keep it wired; recording pauses if the NAS goes offline.'
          : /^\/dev\/md/.test(dev) ? 'This is a RAID array that other things use. A dedicated drive is better.'
          : !/^(ext4|xfs|btrfs)$/.test(type) ? `Formatted ${type}. ext4 is best for constant recording.` : ''
      });
    });
    return out.sort((a, b) => b.free - a.free);
  }
  setRecording(b) {
    const rec = this.cfg.recording;
    if (typeof b.path === 'string') {
      const p = b.path.trim();
      if (p) {
        if (!/^\/(media|mnt|recordings)\//.test(p + '/')) throw new Error('Pick a drive under /media, /mnt or /recordings');
        const dir = path.join(p, 'Valu Dash Recordings');
        try { fs.mkdirSync(dir, { recursive: true }); const t = path.join(dir, '.write-test'); fs.writeFileSync(t, 'ok'); fs.unlinkSync(t); }
        catch (e) { throw new Error(`Valu Dash can't write to ${p} (${e.code || e.message}). Check the drive's permissions.`); }
      }
      if (p !== rec.path) {   // 0.7.245: a new drive takes over at once — every recorder restarts there, the index starts fresh
        this.recs.forEach((r, id) => this.stopRecorder(id, 'Recording drive changed'));
        this.driveOk = null; this.vc = new Map(); this.prep = new Map(); this.usedAt = 0;
        setTimeout(() => { this.driveProbe(); }, 500);
        setTimeout(() => { try { this.reindex(); } catch (e) { /* */ } this.emit('update'); }, 15e3);
        console.log('[rec] recording drive changed:', rec.path || '(none)', '→', p || '(none)');
      }
      rec.path = p;
    }
    if (b.days != null) rec.days = b.days === 0 || b.days === '0' ? 0 : Math.max(1, Math.min(365, Math.round(+b.days) || 14));   // 0 = until the space is full
    if (b.maxPercent != null) rec.maxPercent = Math.max(50, Math.min(97, Math.round(+b.maxPercent) || 95));
    if (b.maxGB != null) rec.maxGB = Math.max(0, Math.round(+b.maxGB) || 0);   // 0 = no folder limit
    this.save({ recording: rec });
    this.syncRecorders(); this.emit('update');
    return rec;
  }
  // 0.7.237: a network drive that stops answering (NAS file sharing hung) froze the whole hub — any file call on it waited
  // forever, so the website went down too. The drive is now checked from a separate process every 15 seconds; while it
  // doesn't answer within 5 seconds, recDir() reports "no drive", so nothing in the hub touches it, and recording starts
  // again by itself when it answers.
  recDir() { const p = this.cfg.recording.path; if (!p || this.driveOk !== true) return ''; return path.join(p, 'Valu Dash Recordings'); }
  driveProbe() {
    const p = this.cfg.recording.path; if (!p) { this.driveOk = null; return; }
    if (this.probing) { if (Date.now() - this.probing > 5000 && this.driveOk !== false) this.driveSet(false, 'not answering'); return; }
    this.probing = Date.now(); let done = false;
    const fin = (ok, why) => { if (done) return; done = true; this.probing = 0; this.driveSet(ok, why); };
    const t = setTimeout(() => { done = true; this.driveSet(false, 'not answering'); setTimeout(() => { this.probing = 0; }, 60e3); }, 5000);
    try {
      const ch = require('child_process').execFile('stat', ['-f', '-c', '%T', p], { timeout: 4500 }, (e, out) => { clearTimeout(t); if (done) return; fin(!e, e ? (e.code === 'ENOENT' ? 'missing' : String(e.message || e).slice(0, 80)) : ''); });
      ch.on('error', () => {});
    } catch (e) { clearTimeout(t); fin(true, ''); }   // no stat tool: don't block recording
  }
  driveSet(ok, why) {
    const was = this.driveOk; this.driveOk = ok;
    if (was === ok) return;
    if (!ok) { console.log('[rec] recording drive ' + (this.cfg.recording.path || '') + ' is ' + (why || 'not answering') + ' — leaving it alone and checking every 15 seconds'); this.driveDown = this.driveDown || Date.now(); }
    else if (was === false) console.log('[rec] recording drive answers again');
    this.emit('update'); this.syncRecorders();
  }

  // ---------- 24/7 recorder ----------
  syncRecorders() {
    if (!this.g2r) return;
    const dir = this.recDir();
    this.all().forEach((c) => {
      const want = !!dir && c.record;
      if (want && !this.recs.get(c.id)) this.startRecorder(c, dir);
      if (!want && this.recs.get(c.id)) this.stopRecorder(c.id);
    });
  }
  async startRecorder(cam, dir) {
    const r = { since: Date.now(), error: '' }; this.recs.set(cam.id, r);
    try { if (cam.kind === 'ring' && !this.isFast(cam.id)) await this.ensureRing(cam.id); } catch (e) { r.error = e.message; }
    if (this.recs.get(cam.id) !== r) return;
    const out = path.join(dir, this.fold(cam), '.recording');
    // 0.7.232: the drive can be missing for a while (NAS rebooting, share not mounted yet after the server starts). This used to
    // throw, leave the camera marked "recording" with nothing running, and never try again until the hub restarted.
    try { fs.mkdirSync(out, { recursive: true }); const t = path.join(out, '.w'); fs.writeFileSync(t, ''); fs.unlinkSync(t); }
    catch (e) {
      r.error = 'Recording drive not reachable (' + (e.code || e.message) + ') — trying again every 30 seconds';
      if (!this.driveDown) { this.driveDown = Date.now(); console.log('[rec] recording drive not reachable:', e.code || e.message, '— will keep trying'); }
      this.emit('update');
      setTimeout(() => { if (this.recs.get(cam.id) === r) { this.recs.delete(cam.id); this.syncRecorders(); } }, 30000);
      return;
    }
    if (this.driveDown) { console.log('[rec] recording drive is back after', Math.round((Date.now() - this.driveDown) / 60000), 'min — recording again'); this.driveDown = 0; }
    const args = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-timeout', '20000000', '-i', RTSP + cam.stream,
      '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-f', 'segment',
      '-segment_time', String(SEGMENT_SECONDS), '-segment_format', 'mpegts',
      '-segment_atclocktime', '1', '-reset_timestamps', '1', '-strftime', '1',
      path.join(out, '%Y-%m-%d_%H-%M-%S.ts')];   // MPEG-TS: survives power cuts and can be read while recording
    // 0.7.175: the piece length must be in the command. In 0.7.165 a comment swallowed it and the recorder wrote 2-second files.
    if (args.indexOf('-segment_time') < 0 || args[args.indexOf('-segment_time') + 1] !== String(SEGMENT_SECONDS)) throw new Error('recorder command lost its piece length');
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    r.proc = p; r.out = out; let errText = ''; this.recLog(cam.id, 'start', 'Recording');
    p.stderr.on('data', (d) => { errText = (errText + d).slice(-400); });
    p.on('exit', (code) => {
      if (this.recs.get(cam.id) !== r) return;
      r.proc = null; r.error = code ? (errText.trim().split('\n').pop() || 'Recorder stopped') : '';
      if (!r.stalled) this.recLog(cam.id, 'stop', code ? 'Camera stopped sending video (' + (r.error || 'recorder stopped').slice(0, 120) + ')' : 'Recorder stopped');
      this.emit('update');
      setTimeout(() => { if (this.recs.get(cam.id) === r) { this.recs.delete(cam.id); this.syncRecorders(); } }, 8000);   // retry
    });
    this.emit('update');
  }
  stopRecorder(id, why) {
    const r = this.recs.get(id); this.recs.delete(id);
    if (r) this.recLog(id, 'stop', why || 'Recording turned off');
    if (r && r.proc) r.proc.kill('SIGINT');
    if (!this.wanted(id)) this.stopLive(id);
  }

  // Move finished 5-minute pieces out of .recording into  Year / Month / Week / Day / Hour  folders, named with what they cover.
  fileSegments() {
    const dir = this.recDir(); if (!dir || !fs.existsSync(dir)) return;
    let cams = []; try { cams = fs.readdirSync(dir); } catch (e) { return; }
    cams.forEach((cn) => {
      const inc = path.join(dir, cn, '.recording');
      let files = []; try { files = fs.readdirSync(inc).filter((f) => FLAT_RE.test(f)).sort(); } catch (e) { return; }
      const live = Array.from(this.recs.values()).some((r) => r.proc && r.out === inc);
      if (live) files.pop();                                   // the newest piece is still being written
      const cam = this.all().find((c) => this.fold(c) === cn);
      const nextOf = (i) => { const nx = files[i + 1] || (live ? (fs.readdirSync(inc).filter((x) => FLAT_RE.test(x)).sort().pop()) : null); return nx ? timeOfPath(nx) : 0; };
      files.forEach((f, i) => {
        const t = timeOfPath(f), to = this.filedPath(path.join(dir, cn), cn, t, path.extname(f), nextOf(i), path.join(inc, f));
        try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(path.join(inc, f), to); this.indexPiece(dir, cn, to, t, nextOf(i)); if (cam && this.cfg.recording.warm !== false) this.warm(cam.id, path.relative(path.join(dir, cn), to)); this.emit('filed', { cam: cam ? cam.id : cn, camName: cn, file: to, t, rel: path.relative(dir, to) }); } catch (e) { /* try next sweep */ }
      });
    });
  }
  // 0.7.175: hubs 0.7.165 to 0.7.174 wrote 2-second pieces. Join them back into 5-minute files, a few at a time, without
  // re-encoding. The short pieces are only removed after the joined file is written and its size checked.
  async mergeShort() {
    if (this.merging) return; this.merging = true; let done = 0;
    try {
      const root = this.recDir(); if (!root || !fs.existsSync(root)) return;
      const days = [0, 1, 2].map((i) => ymdOf(Date.now() - i * 864e5)), SLOT = SEGMENT_SECONDS * 1000;
      for (const c of this.all()) {
        const cn = this.fold(c), cdir = path.join(root, cn);
        for (const day of days) {
          let list; try { list = this.recordings(c.id, day).filter((r) => r.kind === 'rec' && !r.live && /\.ts$/i.test(r.file) && !/\.recording/.test(r.file)); } catch (e) { continue; }
          const slots = new Map();
          list.forEach((r) => { if (r.end - r.start >= 30000) return; const k = Math.floor(r.start / SLOT); if (!slots.has(k)) slots.set(k, []); slots.get(k).push(r); });
          for (const [k, parts] of slots) {
            if (parts.length < 2 || (k + 1) * SLOT > Date.now() - 180e3) continue;   // one piece is nothing to join; a slot still filling waits
            if (await this.joinParts(cdir, cn, parts, (k + 1) * SLOT)) done++;
            if (done >= 60) return;
          }
        }
      }
    } catch (e) { console.log('[cameras] joining short pieces:', e.message); }
    finally { this.merging = false; if (done) { console.log('[cameras] joined short pieces into ' + done + ' five-minute files'); this.usedAt = 0; this.emit('update'); } }
  }
  joinParts(cdir, cn, parts, slotEnd) {
    return new Promise((ok) => {
      const first = parts[0], last = parts[parts.length - 1], dirOf = path.dirname(path.join(cdir, first.file));
      const tmp = path.join(dirOf, '.join-' + first.start + '.ts'), listF = tmp + '.txt';
      try { fs.writeFileSync(listF, parts.map((x) => "file '" + path.join(cdir, x.file).replace(/'/g, "'\\''") + "'").join('\n') + '\n'); } catch (e) { return ok(false); }
      const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listF, '-map', '0', '-c', 'copy', '-f', 'mpegts', '-y', tmp], { stdio: 'ignore' });
      const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 120e3);
      p.on('error', () => { clearTimeout(to); ok(false); });
      p.on('exit', (code) => {
        clearTimeout(to); try { fs.rmSync(listF, { force: true }); } catch (e) { /* */ }
        let good = false;
        try { const sum = parts.reduce((a, x) => a + fs.statSync(path.join(cdir, x.file)).size, 0); good = code === 0 && fs.statSync(tmp).size > sum * 0.9; } catch (e) { /* */ }
        if (!good) { try { fs.rmSync(tmp, { force: true }); } catch (e) { /* */ } return ok(false); }
        const end = Math.max(first.start + 60e3, Math.min(slotEnd, Math.ceil(last.end / 60e3) * 60e3));
        const dest = path.join(dirOf, pieceName(cn, first.start, end, '.ts'));
        try { fs.renameSync(tmp, dest); parts.forEach((x) => { const f = path.join(cdir, x.file); this.idx.remove(cn, x.file); if (f !== dest) fs.rmSync(f, { force: true }); }); this.indexPiece(path.dirname(cdir), cn, dest, first.start, end); ok(true); } catch (e) { ok(false); }
      });
    });
  }
  // Where a finished piece goes: …/Day/Hour/<Camera> <date> <from>-<to>.ts  (to = the next piece's start, or the 5-minute mark)
  filedPath(camDir, camName, t, ext, next, src) {
    const d = new Date(t), slot = t + SEGMENT_SECONDS * 1000 - (t % (SEGMENT_SECONDS * 1000) ? (t % (SEGMENT_SECONDS * 1000)) : 0);
    let end = slot;
    try { if (src) { const mt = fs.statSync(src).mtimeMs; if (mt > t) end = Math.min(end, Math.round(mt / 60e3) * 60e3 || end); } } catch (e) { /* keep */ }
    if (next && next > t) end = Math.min(end, next);
    if (end - t < 60e3) end = t + 60e3;
    return path.join(camDir, dayFolder(ymdOf(t)), hourFolder(d.getHours()), pieceName(camName, t, end, ext));
  }
  // One-time move of footage filed the old way (Day/10-05-00.ts) into the new Week / Hour folders with full names.
  migrateLayout() {
    const dir = this.recDir(); if (!dir || !fs.existsSync(dir)) return 0;
    let moved = 0, cams = []; try { cams = fs.readdirSync(dir); } catch (e) { return 0; }
    cams.forEach((cn) => {
      const cd = path.join(dir, cn); let ys = []; try { ys = fs.readdirSync(cd).filter((y) => /^\d{4}$/.test(y)); } catch (e) { return; }
      ys.forEach((y) => { let ms = []; try { ms = fs.readdirSync(path.join(cd, y)).filter((m) => /^\d{2} /.test(m)); } catch (e) { return; }
        ms.forEach((m) => { let ds = []; try { ds = fs.readdirSync(path.join(cd, y, m)).filter((d) => /^\d{2} /.test(d)); } catch (e) { return; }
          ds.forEach((dn) => {
            const od = path.join(cd, y, m, dn), ymd = `${y}-${m.slice(0, 2)}-${dn.slice(0, 2)}`;
            let fl = []; try { fl = fs.readdirSync(od).filter((f) => /^\d{2}-\d{2}-\d{2}\.(ts|mp4)$/.test(f)).sort(); } catch (e) { return; }
            fl.forEach((f, i) => {
              const t = timeOfPath(path.join(od, f)), nx = fl[i + 1] ? timeOfPath(path.join(od, fl[i + 1])) : 0;
              const to = this.filedPath(cd, cn, t, path.extname(f), nx, path.join(od, f));
              try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(path.join(od, f), to); moved++; } catch (e) { /* next time */ }
            });
            const oc = path.join(od, 'clips');
            if (fs.existsSync(oc)) { const nc = path.join(cd, dayFolder(ymd), 'clips'); try { fs.mkdirSync(nc, { recursive: true }); fs.readdirSync(oc).forEach((f) => { try { fs.renameSync(path.join(oc, f), path.join(nc, f)); moved++; } catch (e) { /* */ } }); } catch (e) { /* */ } }
          });
        });
      });
      this.pruneEmpty(cd, 1);
    });
    if (moved) console.log('[cameras] filed', moved, 'recordings into the Week / Hour folders');
    return moved;
  }
  walk(base, out, depth) {
    let list = []; try { list = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { return; }
    list.forEach((e) => {
      const fp = path.join(base, e.name);
      if (e.isDirectory()) { if (depth < 7 && e.name !== 'Exports' && e.name !== '.thumbs') this.walk(fp, out, depth + 1); return; }
      if (!/\.(ts|mp4|jpg)$/.test(e.name)) return;
      const t = timeOfPath(fp); if (!t) return;
      let size = 0; try { size = fs.statSync(fp).size; } catch (er) { return; }
      out.push({ path: fp, size, t });
    });
  }
  // Every recording file (and event picture) with its time, oldest first. Exports are never touched.
  listFiles() {
    const dir = this.recDir(), out = [];
    if (!dir || !fs.existsSync(dir)) return out;
    // 0.7.176: answered from the index (one query) instead of walking every folder on the recording drive
    if (this.idx.ok && this.idx.meta('ready') === '1' && this.idx.meta('root') === dir) return this.idx.files().map((r) => ({ path: path.join(dir, r.cam, r.rel), size: r.size, t: r.start, cam: r.cam, rel: r.rel, end: r.end }));
    this.walk(dir, out, 0);
    return out.sort((a, b) => a.t - b.t);
  }
  // Rebuild / check the index from the folders (at start, every 6 hours, after big changes). The footage never depends on it.
  reindex() {
    const dir = this.recDir(); if (!this.idx.ok || !dir || !fs.existsSync(dir)) return 0;
    const out = []; this.walk(dir, out, 0);
    const list = [];
    out.forEach((f) => { const r = this.idx.split(dir, f.path); if (!r) return; const e = endOfPath(path.basename(f.path)); list.push({ cam: r.cam, rel: r.rel, start: f.t, end: e > f.t ? e : f.t + SEGMENT_SECONDS * 1000, size: f.size }); });
    try { this.idx.replaceAll(dir, list); console.log('[index] ' + list.length + ' recorded files indexed'); } catch (e) { console.log('[index] rebuild failed:', e.message); }
    this.usedAt = 0; return list.length;
  }
  indexPiece(root, cn, full, start, next) {
    try {
      const rel = path.relative(path.join(root, cn), full), cap = start + SEGMENT_SECONDS * 1000 + 5000;
      let end = next && next > start ? next : (endOfPath(path.basename(full)) || cap); end = Math.min(end, cap);
      this.idx.upsert(cn, rel, start, end, fs.statSync(full).size); this.idx.queueThumbs(root, cn, rel, start, end, true);
    } catch (e) { /* the index is a cache */ }
  }
  // Protected footage: a camera + a time range that retention never deletes (bookmarks). Saved clips are separate and also kept.
  protectAdd(id, start, end, note) { const cn = path.basename(this.camDir(id).dir); this.idx.protect(cn, start, end, note); return this.protectList(); }
  protectRemove(pid) { this.idx.unprotect(pid); return this.protectList(); }
  protectList() {
    const byFolder = {}; this.all().forEach((c) => { byFolder[this.fold(c)] = c; });
    return this.idx.protects().map((p) => ({ pid: p.id, cam: (byFolder[p.cam] || {}).id || 'arch:' + p.cam, name: (byFolder[p.cam] || {}).name || p.cam, start: p.start, end: p.end, note: p.note || '', at: p.at || 0,
      bytes: this.idx.range(p.cam, p.start, p.end).reduce((a, r) => a + r.size, 0) }));
  }
  // Delete one recorded file with its index row and its thumbnails.
  rmPiece(f) { const dir = this.recDir(); fs.rmSync(f.path, { force: true }); if (dir) { const r = this.idx.removePath(dir, f.path); if (r) this.idx.removePack(dir, r.cam, r.rel); } }
  // Loop recording: drop footage past the keep-days, then the oldest footage whenever the folder limit
  // or the drive's fill limit is reached — new recordings always have room.
  async cleanup() {
    const dir = this.recDir(); if (!dir || !fs.existsSync(dir)) return;
    const { days, maxPercent, maxGB } = this.cfg.recording, cutoff = days > 0 ? Date.now() - days * 864e5 : 0;   // 0 days = keep until the space is full
    const SEGMS = SEGMENT_SECONDS * 1000, prot = (f) => { const r = f.cam ? f : this.idx.split(dir, f.path); return !!r && this.idx.isProtected(r.cam, f.t, f.end || f.t + SEGMS); };
    const files = this.listFiles().filter((f) => !prot(f)), keep = [];   // protected footage is never deleted automatically
    files.forEach((f) => { if (f.t < cutoff) this.rmPiece(f); else keep.push(f); });
    const used = () => { const st = fs.statfsSync(dir); return 100 - (st.bavail / st.blocks) * 100; };
    const safe = Date.now() - 2 * 3600e3;   // never delete the last two hours
    let looped = false;
    if (maxGB > 0) {
      let total = keep.reduce((a, f) => a + f.size, 0); const cap = maxGB * 1e9;
      for (const f of keep) { if (total <= cap) break; if (f.t < safe) { this.rmPiece(f); total -= f.size; f.gone = true; looped = true; } }
    }
    const rest = keep.filter((f) => !f.gone);
    for (let i = 0; i < rest.length && used() >= maxPercent; i += 20) {
      rest.slice(i, i + 20).forEach((f) => { if (f.t < safe) { this.rmPiece(f); looped = true; } });
    }
    if (looped) { this.loopingSince = this.loopingSince || Date.now(); this.emit('update'); }
    this.pruneEmpty(dir, 0);
  }
  pruneEmpty(d, depth) {
    let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    list.forEach((e) => { if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'Exports') this.pruneEmpty(path.join(d, e.name), depth + 1); });
    if (depth >= 2) { try { if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch (e) { /* not empty */ } }
  }

  // ---------- playback, in/out export, live clips ----------
  // ---- 0.7.166 old camera footage: a recordings folder that no camera uses any more (the camera was removed or replaced).
  // It is only listed; nothing is deleted until the person chooses "Delete now" or "Delete after N days".
  orphans() {
    const dir = this.recDir(); if (!dir) return [];
    const used = new Set(this.all().map((c) => this.fold(c)));
    let L = []; try { L = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !used.has(e.name)).map((e) => e.name); } catch (e) { /* no drive */ }
    return L.filter((n) => { try { return fs.readdirSync(path.join(dir, n)).some((y) => /^\d{4}$/.test(y) || y === '.recording'); } catch (e) { return false; } });
  }
  archiveList() {
    const st = (this.store.config.cams || {}).archive || {};
    return this.orphans().map((n) => { let days = []; try { days = this.days('arch:' + n); } catch (e) { /* */ } const a = st[n] || {}; return { id: 'arch:' + n, name: n, days: days.length, first: days[0] || null, last: days[days.length - 1] || null, deleteAt: a.deleteAt || null, keep: !!a.keep }; });
  }
  archiveSet(name, action, days) {
    name = String(name || ''); if (!this.orphans().includes(name)) throw new Error('That footage belongs to a camera that is still here');
    const st = Object.assign({}, (this.store.config.cams || {}).archive);
    if (action === 'delete') { fs.rmSync(path.join(this.recDir(), name), { recursive: true, force: true }); this.idx.removeCam(name); delete st[name]; console.log('[cameras] old footage deleted:', name); }
    else if (action === 'expire') st[name] = { deleteAt: Date.now() + Math.max(1, Math.min(365, +days || 30)) * 864e5 };
    else st[name] = { keep: true };
    this.save({ archive: st }); return { ok: true, list: this.archiveList() };
  }
  archiveSweep() {
    const st = Object.assign({}, (this.store.config.cams || {}).archive), orph = this.orphans(); let ch = false;
    Object.keys(st).forEach((n) => {
      if (!orph.includes(n)) { delete st[n]; ch = true; return; }                       // the camera is back (or the folder is gone): forget the choice
      if (st[n].deleteAt && Date.now() > st[n].deleteAt) { try { fs.rmSync(path.join(this.recDir(), n), { recursive: true, force: true }); console.log('[cameras] old footage deleted after its keep time:', n); } catch (e) { /* */ } delete st[n]; ch = true; }
    });
    if (ch) this.save({ archive: st });
  }
  camDir(id) {
    if (/^arch:/.test(String(id))) { const n = String(id).slice(5), d0 = this.recDir(); if (!d0 || n !== path.basename(n) || !fs.existsSync(path.join(d0, n)) || this.all().some((c) => safeName(c.name) === n)) throw new Error('Unknown camera'); return { cam: { id, name: n, archived: true }, dir: path.join(d0, n) }; }
    const cam = this.all().find((c) => c.id === id), dir = this.recDir();
    if (!cam || !dir) throw new Error(dir ? 'Unknown camera' : 'Choose a recording drive in Cameras → Setup first');
    return { cam, dir: path.join(dir, this.fold(cam)) };
  }
  stampTime(name) { return timeOfPath(name); }
  days(id) {
    const { dir } = this.camDir(id), set = new Set();
    const yrs = (() => { try { return fs.readdirSync(dir).filter((y) => /^\d{4}$/.test(y)); } catch (e) { return []; } })();
    yrs.forEach((y) => { let ms = []; try { ms = fs.readdirSync(path.join(dir, y)); } catch (e) { /* none */ }
      ms.forEach((m) => { let ds = []; try { ds = fs.readdirSync(path.join(dir, y, m)); } catch (e) { /* none */ }
        ds.forEach((d) => {
          if (!/^\d{2}/.test(m)) return;
          if (/^\d{2}/.test(d)) set.add(`${y}-${m.slice(0, 2)}-${d.slice(0, 2)}`);
          else if (/^Week/.test(d)) { let dd = []; try { dd = fs.readdirSync(path.join(dir, y, m, d)); } catch (e) { /* none */ } dd.forEach((x) => { if (/^\d{2}/.test(x)) set.add(`${y}-${m.slice(0, 2)}-${x.slice(0, 2)}`); }); }
        }); }); });
    try { fs.readdirSync(path.join(dir, '.recording')).forEach((f) => { if (FLAT_RE.test(f)) set.add(f.slice(0, 10)); }); } catch (e) { /* none */ }
    return Array.from(set).sort().reverse();
  }
  // All days with footage in one month, for the calendar: { 'YYYY-MM-DD': [camera ids] }
  calendar(month) {
    const out = {};
    this.all().forEach((c) => { let ds = []; try { ds = this.days(c.id); } catch (e) { return; } ds.forEach((d) => { if (d.startsWith(month)) (out[d] = out[d] || []).push(c.id); }); });
    return out;
  }
  recordings(id, day) {
    const { dir } = this.camDir(id), out = [], df = dayFolder(day), cnm = path.basename(dir);
    try { fs.readdirSync(path.join(dir, df)).forEach((h) => { if (!/^\d{2} \(/.test(h)) return; fs.readdirSync(path.join(dir, df, h)).filter((f) => PIECE_RE.test(f)).forEach((f) => { const rel = path.join(df, h, f); out.push({ file: rel, start: timeOfPath(f), end0: endOfPath(f), kind: 'rec' }); }); }); } catch (e) { /* none */ }
    const odf = oldDayFolder(day);   // anything still filed the old way (before it's moved)
    try { fs.readdirSync(path.join(dir, odf)).filter((f) => /^\d{2}-\d{2}-\d{2}\.(ts|mp4)$/.test(f)).forEach((f) => out.push({ file: path.join(odf, f), start: timeOfPath(path.join(odf, f)), kind: 'rec' })); } catch (e) { /* none */ }
    try { fs.readdirSync(path.join(dir, '.recording')).filter((f) => f.startsWith(day + '_')).forEach((f) => out.push({ file: '.recording/' + f, start: timeOfPath(f), kind: 'rec', live: true })); } catch (e) { /* none */ }
    out.sort((a, b) => a.start - b.start);
    out.forEach((r, i) => {
      const next = out[i + 1];
      let end = r.end0 || r.start + SEGMENT_SECONDS * 1000; delete r.end0;
      if (!r.live) { const row = this.idx.get(cnm, r.file); if (row) end = Math.min(end, row.end); else try { const st = fs.statSync(path.join(dir, r.file)); if (st.mtimeMs > r.start) end = Math.min(end, st.mtimeMs); if (PIECE_RE.test(r.file)) this.idx.upsert(cnm, r.file, r.start, end, st.size); } catch (e) { /* keep */ } }
      if (r.live && !next) end = Math.max(end, Date.now());
      r.end = next ? Math.min(next.start, Math.max(end, r.start + 1000)) : Math.max(end, r.start + 1000);
    });
    let clips = [];
    try { clips = fs.readdirSync(path.join(dir, df, 'clips')).sort().map((f) => ({ file: path.join(df, 'clips', f), start: timeOfPath(path.join(df, 'clips', f)), end: timeOfPath(path.join(df, 'clips', f)) + 30e3, kind: /-ding\./.test(f) ? 'ding' : 'motion' })); } catch (e) { /* none */ }
    return out.concat(clips);
  }
  safeFile(id, rel) {
    const { dir } = this.camDir(id);
    let f = path.normalize(path.join(dir, rel));
    if (!f.startsWith(dir + path.sep)) throw new Error('Recording not found');
    if (!fs.existsSync(f)) {        // filed (or moved to the new folders) meanwhile: find the piece that starts at the same moment
      const t = timeOfPath(rel);
      if (t) { const hd = path.join(dir, dayFolder(ymdOf(t)), hourFolder(new Date(t).getHours())); try { const hit = fs.readdirSync(hd).find((x) => PIECE_RE.test(x) && timeOfPath(x) === t); if (hit) f = path.join(hd, hit); } catch (e) { /* none */ } }
    }
    if (!fs.existsSync(f)) throw new Error('Recording not found');
    return f;
  }
  // Stream a recording to the browser as MP4 (no re-encoding).
  // Playback. Safari (iPhone, iPad, Mac) only plays video it can jump around in (HTTP "Range" requests), so
  // each recording piece is turned into a proper MP4 once (a quick copy, no re-encoding), kept a while, and
  // served in ranges. The piece still being recorded is re-made each time so it includes the newest minutes.
  // Time of the first full picture (keyframe) in a recording piece. Safari shows green/grey blocks if a video
  // starts on anything else, so playback copies always start exactly there.
  firstKey(f) {
    return new Promise((ok) => {
      const p = spawn(process.env.FFPROBE || FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey', '-read_intervals', '%+15', '-show_entries', 'frame=best_effort_timestamp_time:format=start_time', '-of', 'csv=p=0', f], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('error', () => ok(0));
      p.on('close', () => { const nums = out.split(/\s+/).map(parseFloat).filter((n) => !isNaN(n)); if (nums.length < 2) return ok(0); const st = nums[nums.length - 1], k = nums[0]; ok(Math.max(0, k - st)); });
    });
  }
  // Where the playable copy really starts: it begins on the first full picture, a moment after the file's own start.
  async playOffset(id, rel) {
    const f = this.safeFile(id, rel); if (f.endsWith('.mp4')) return { offset: 0 };
    this.koff = this.koff || new Map(); if (this.koff.has(f)) return { offset: this.koff.get(f) };
    const k0 = await this.firstKey(f), v = k0 > 0.05 ? +k0.toFixed(3) : 0; this.koff.set(f, v); if (this.koff.size > 500) this.koff.clear();
    return { offset: v };
  }
  // What the picture is stored as. iPhone/iPad/Mac only play H.265 when the file labels it "hvc1" (not "hev1"),
  // and H.264 as "avc1" — so the playable copy is always labelled to match what is really inside.
  vcodec(f) {
    this.vc = this.vc || new Map(); if (this.vc.has(f)) return Promise.resolve(this.vc.get(f));
    return new Promise((ok) => {
      const p = spawn(process.env.FFPROBE || FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,width,height,avg_frame_rate', '-of', 'json', f], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('error', () => ok({ codec: '', tag: '', audio: '' }));
      p.on('close', () => {
        let st = []; try { st = JSON.parse(out).streams || []; } catch (e) { /* unreadable */ }
        const vs = st.find((x) => x.codec_type === 'video') || {}, as = st.find((x) => x.codec_type === 'audio') || {};
        const v = { codec: String(vs.codec_name || '').toLowerCase(), tag: String(vs.codec_tag_string || '').toLowerCase(), profile: String(vs.profile || ''), pix: String(vs.pix_fmt || ''), w: vs.width || 0, h: vs.height || 0, fps: (() => { const q = String(vs.avg_frame_rate || '').split('/'); return +q[1] ? +q[0] / +q[1] : 0; })(), audio: String(as.codec_name || '').toLowerCase() };
        if (this.vc.size > 800) this.vc.clear(); if (v.codec) this.vc.set(f, v); ok(v);
      });
    });
  }
  // What a recording piece is made of, in words — shown when a browser refuses to play it.
  async probe(id, rel) { const v = await this.vcodec(this.safeFile(id, rel)); return { video: v.codec ? v.codec.toUpperCase().replace('HEVC', 'H.265').replace('H264', 'H.264') + (v.profile ? ' ' + v.profile : '') + (v.pix ? ' ' + v.pix : '') + (v.w ? ' ' + v.w + '×' + v.h : '') : 'unknown', audio: v.audio || 'none', raw: v }; }
  // Getting a piece ready can take a while when it has to be converted. The page asks for that first and waits here,
  // so the video request itself is always answered at once (a slow answer is what phones and Apache give up on).
  prepare(id, rel, fix) {
    const f = this.safeFile(id, rel), k = f + (fix ? '|fix' : '');
    this.prep = this.prep || new Map();
    let j = this.prep.get(k);
    if (!j || (j.done && Date.now() - j.at > 30e3)) {
      j = { done: false, error: null, at: Date.now() }; this.prep.set(k, j); if (this.prep.size > 200) this.prep.delete(this.prep.keys().next().value);
      this.playFile(id, rel, fix).then(() => { j.done = true; j.at = Date.now(); }, (e) => { j.done = true; j.error = e.message; j.at = Date.now(); });
    }
    return { ready: j.done && !j.error, error: j.error || null, waited: Math.round((Date.now() - j.at) / 1000) };
  }
  async play(id, rel, res, ss, range, fix) {
    const out = await this.playFile(id, rel, fix);
    if (!range || /bytes=0-/.test(range)) this.warmNext(id, rel);
    const size = fs.statSync(out).size, m = /bytes=(\d*)-(\d*)/.exec(range || '');
    if (m) {
      const start = m[1] ? +m[1] : Math.max(0, size - +m[2]), end = m[2] && m[1] ? Math.min(+m[2], size - 1) : size - 1;
      if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Cache-Control': 'no-store' });
      return fs.createReadStream(out, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size, 'Cache-Control': 'no-store' });
    fs.createReadStream(out).pipe(res);
  }
  // Playable copies are kept for 3 hours (recent footage is what gets watched), and never more than 15 GB.
  tidyCache(cdir) {
    if (Date.now() - (this.tidyAt || 0) < 60e3) return; this.tidyAt = Date.now();
    try {
      const all = fs.readdirSync(cdir).map((n) => { const fp = path.join(cdir, n); try { const st = fs.statSync(fp); return { fp, t: st.mtimeMs, size: st.size }; } catch (e) { return null; } }).filter(Boolean).sort((a, b) => a.t - b.t);
      let total = all.reduce((a, x) => a + x.size, 0);
      all.forEach((x) => { if (Date.now() - x.t > 3 * 3600e3 || total > 15e9) { try { fs.unlinkSync(x.fp); total -= x.size; } catch (e) { /* */ } } });
    } catch (e) { /* */ }
  }
  // Get pieces ready before anyone asks: every finished piece as it's filed, and the next piece whenever one is played,
  // so pressing play (or playing on into the next five minutes) starts at once. One at a time, newest first.
  warm(id, rel) {
    this.warmQ = this.warmQ || []; if (this.warmQ.some((x) => x.id === id && x.rel === rel)) return;
    this.warmQ.push({ id, rel }); if (this.warmQ.length > 40) this.warmQ.shift();
    if (this.warming) return; this.warming = true;
    const next = () => { const j = this.warmQ.pop(); if (!j) { this.warming = false; return; } this.playFile(j.id, j.rel, false).catch(() => {}).finally(() => setTimeout(next, 200)); };
    setTimeout(next, 500);
  }
  warmNext(id, rel) {
    try {
      const t = timeOfPath(rel); if (!t) return; const list = this.recordings(id, ymdOf(t)).filter((x) => x.kind === 'rec' && !x.live);
      const i = list.findIndex((x) => x.start === t); if (i >= 0 && list[i + 1]) this.warm(id, list[i + 1].file);
    } catch (e) { /* */ }
  }
  // ---- 0.7.165 instant playback: a recorded piece that is already H.264 + AAC (or silent) plays exactly as stored, through
  // an HLS playlist that points at the stored file. Nothing is converted, so it starts at once and scrubs fast.
  // 0.7.246: instant replay. A recording plays through the camera engine like a live camera, so every screen shows it
  // with the same player as live view and it starts in a second or two: the hub reads the recorded file at normal speed
  // from the chosen moment (following it while it is still being recorded) and sends it into one of the engine's replay
  // slots. No whole-file copy has to be built or downloaded first.
  async replay(id, t, prev, compat) {
    t = Number(t); if (!t) throw new Error('Which moment?');
    if (prev) this.replayStop(prev);
    const segs = this.recordings(id, ymdOf(t)).filter((x) => x.kind === 'rec').sort((a, b) => a.start - b.start);
    const seg = segs.find((x) => t >= x.start && t < x.end) || segs.find((x) => x.start >= t && x.start - t < 120e3);
    if (!seg) throw new Error('No recording kept for that moment');
    const f = this.safeFile(id, seg.file), off = Math.max(0, (Math.max(t, seg.start) - seg.start) / 1000);
    this.replays = this.replays || new Map();
    let slot = REPLAY_SLOTS.find((n) => !this.replays.has(n));
    if (!slot) { slot = Array.from(this.replays.entries()).sort((a, b) => a[1].t - b[1].t)[0][0]; this.replayStop(slot); }   // all busy: reuse the oldest
    if (this.opusOk == null) { try { this.opusOk = /libopus/.test(require('child_process').execFileSync(FFMPEG, ['-hide_banner', '-encoders'], { timeout: 5000 }).toString()); } catch (e) { this.opusOk = false; } }
    // A finished piece is seeked normally. The piece still being recorded can't be seeked, so the hub jumps by position in
    // the file instead (the cameras record at a steady bit rate), 2 s early so the picture starts on a full frame, and follows it.
    // 0.7.248: never converted unless asked for (compat) — the event window now plays recordings natively (hlsvod.js);
    // this engine replay is kept only for older screens.
    let vc = {}; try { vc = await Promise.race([this.vcodec(f), new Promise((r) => setTimeout(() => r({}), 4000))]); } catch (e) { /* unknown */ }
    const conv = !!compat;
    const vEnc = conv ? ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-vf', 'scale=-2:720', '-g', '40', '-b:v', '2500k', '-maxrate', '3000k', '-bufsize', '3000k'] : ['-c:v', 'copy'];
    let pos = [];
    if (off > 0.5 && seg.live) { try { const size = fs.statSync(f).size, el = Math.max(1, (Date.now() - seg.start) / 1000), at = Math.max(0, Math.min(off, el) - 2) / el; pos = ['-skip_initial_bytes', String(Math.floor(size * at / 188) * 188)]; } catch (e) { /* from the start */ } }
    else if (off > 0.5) pos = ['-ss', off.toFixed(2)];
    const args = ['-hide_banner', '-loglevel', 'error', '-probesize', '1000000', '-analyzeduration', '1000000', '-re'].concat(pos, seg.live ? ['-follow', '1'] : [], ['-i', 'file:' + f, '-map', '0:v:0'],
      vEnc, this.opusOk ? ['-map', '0:a:0?', '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000'] : ['-an'],
      ['-rtsp_transport', 'tcp', '-f', 'rtsp', 'rtsp://127.0.0.1:' + G2R_RTSP_PORT + '/' + slot]);
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let err = ''; p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    const x = { t: Date.now(), p, id }; this.replays.set(slot, x);
    p.on('close', (code) => { if (this.replays.get(slot) === x) { this.replays.delete(slot); if (code) console.log('[replay]', id, seg.file, 'stopped:', err.trim().split('\n').slice(-2).join(' | ')); } });
    // wait until the engine has the picture (up to 8 s) so the player connects straight away
    for (let i = 0; i < 32; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (p.exitCode != null) throw new Error('That recording can’t be replayed (' + (err.trim().split('\n').pop() || 'stopped') + ')');
      try { const j = await (await fetch(G2R_API + '/api/streams?src=' + slot, { signal: AbortSignal.timeout(1500) })).json(); if ((j.producers || []).length) { x.ready = true; break; } } catch (e) { /* not yet */ }
    }
    if (!x.ready) { console.log('[replay]', id, seg.file, 'no picture after 8 s (' + (vc.codec || '?') + ' ' + (vc.w || '?') + 'x' + (vc.h || '?') + '):', err.trim().split('\n').pop() || 'nothing from ffmpeg'); this.replayStop(slot); throw new Error('The replay didn’t start'); }
    console.log('[replay]', id, seg.file, 'at', Math.round(off) + ' s', conv ? '(converted from ' + (vc.codec || '?') + ' ' + (vc.w || '?') + 'x' + (vc.h || '?') + ' to 720p H.264)' : '(as recorded)');
    clearInterval(this.replayT); this.replayT = setInterval(() => { this.replays.forEach((v, n) => { if (Date.now() - v.t > 15 * 60e3) this.replayStop(n); }); if (!this.replays.size) clearInterval(this.replayT); }, 60e3);
    return { stream: slot, start: Math.max(t, seg.start), live: !!seg.live, file: seg.file };
  }
  replayStop(name) {
    const x = (this.replays || new Map()).get(String(name || '')); if (!x) return { ok: false };
    this.replays.delete(String(name)); try { x.p.kill('SIGKILL'); } catch (e) { /* gone */ }
    return { ok: true };
  }
  async hlsOk(id, rel) {
    const f = this.safeFile(id, rel); if (!/\.ts$/i.test(f) || /[\\/]\.recording[\\/]/.test(f)) return false;
    const vc = await this.vcodec(f);
    return vc.codec === 'h264' && (!vc.pix || /^yuvj?420p$/.test(vc.pix)) && (!vc.audio || /^(aac|mp3|ac3|eac3)$/.test(vc.audio));
  }
  segDur(id, rel) { const t = timeOfPath(rel); let d = SEGMENT_SECONDS; try { const x = this.recordings(id, ymdOf(t)).find((r) => r.file === rel); if (x && x.end > x.start) d = (x.end - x.start) / 1000; } catch (e) { /* */ } return Math.max(1, Math.min(SEGMENT_SECONDS + 30, d)); }
  hlsOne(id, rel) {
    const d = this.segDur(id, rel), t = timeOfPath(rel);
    return ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:' + Math.ceil(d), '#EXT-X-MEDIA-SEQUENCE:0', t ? '#EXT-X-PROGRAM-DATE-TIME:' + new Date(t).toISOString() : '',
      '#EXTINF:' + d.toFixed(3) + ',', 'seg?id=' + encodeURIComponent(id) + '&file=' + encodeURIComponent(rel), '#EXT-X-ENDLIST', ''].filter((x, i, A) => x || i === A.length - 1).join('\n');
  }
  // A whole day as one playlist (for the apps' native player): every finished piece, each with its clock time
  async hlsDay(id, day) {
    const list = this.recordings(id, day).filter((x) => x.kind === 'rec' && !x.live && /\.ts$/i.test(x.file));
    if (!list.length) throw new Error('No video that day');
    if (!(await this.hlsOk(id, list[0].file)) || !(await this.hlsOk(id, list[list.length - 1].file))) throw new Error('These recordings need converting');
    const L = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:' + (SEGMENT_SECONDS + 30), '#EXT-X-MEDIA-SEQUENCE:0'];
    list.forEach((x, i) => { const d = x.end > x.start ? (x.end - x.start) / 1000 : SEGMENT_SECONDS; if (i) L.push('#EXT-X-DISCONTINUITY'); L.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(x.start).toISOString(), '#EXTINF:' + d.toFixed(3) + ',', 'seg?id=' + encodeURIComponent(id) + '&file=' + encodeURIComponent(x.file)); });
    L.push('#EXT-X-ENDLIST', ''); return L.join('\n');
  }
  rawSeg(id, rel, res, range) {
    const f = this.safeFile(id, rel), size = fs.statSync(f).size, m = /bytes=(\d*)-(\d*)/.exec(range || '');
    let a = 0, b = size - 1; if (m) { if (m[1] === '') { a = Math.max(0, size - +m[2]); } else { a = +m[1]; if (m[2] !== '') b = Math.min(size - 1, +m[2]); } }
    if (a > b || a >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    res.writeHead(m ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp2t', 'Content-Length': b - a + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' }, m ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size } : {}));
    fs.createReadStream(f, { start: a, end: b }).pipe(res);
  }
  // Builds (once) the copy of a piece that browsers can play, and says where it is. Two requests for the same piece share one build.
  playFile(id, rel, fix) {
    const k = this.safeFile(id, rel) + (fix ? '|fix' : '');
    this.building = this.building || new Map();
    if (this.building.has(k)) return this.building.get(k);
    const pr = this.playBuild(id, rel, fix).catch((e) => this.playBuild(id, rel, !fix).catch(() => { throw e; })).finally(() => this.building.delete(k));   // 0.7.165: if one way fails, try the other before giving up
    this.building.set(k, pr); return pr;
  }
  async playBuild(id, rel, fix) {
    let ss = 0;   // whole piece every time (cached); the page jumps to the right second itself, so Safari seeks cleanly
    const f = this.safeFile(id, rel), live = /[\\/]\.recording[\\/]/.test(f);
    const cdir = path.join(this.dir, 'playcache'); fs.mkdirSync(cdir, { recursive: true });
    const vc = await this.vcodec(f), hevc = /hevc|h265/.test(vc.codec), vtag = hevc ? 'hvc1' : 'avc1';
    // Pictures phones can't decode as they are (10-bit, 4:2:2/4:4:4, or neither H.264 nor H.265) are converted straight away
    if (!fix && vc.codec && (!/^(h264|hevc|h265)$/.test(vc.codec) || (vc.pix && !/^yuvj?420p$/.test(vc.pix)))) fix = true;
    const acopy = !vc.audio || /^(aac|mp3|alac|ac3|eac3)$/.test(vc.audio);   // camera sound formats (G.711, Opus, PCM) don't play inside MP4 on iPhone
    const key = require('crypto').createHash('sha1').update(f + '|v3|' + (ss || 0) + (fix ? '|fix' : '') + (live ? '|' + Math.floor(Date.now() / 60000) : '')).digest('hex').slice(0, 20);
    const out = path.join(cdir, key + '.mp4');
    if (!fs.existsSync(out)) {
      if (fix) {
        // repair: rebuild the picture track from scratch (fixes a frozen picture while the sound keeps going)
        await new Promise((ok, bad) => {
          const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+genpts+discardcorrupt+igndts', '-err_detect', 'ignore_err', '-i', f, '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '26', '-pix_fmt', 'yuv420p', '-g', '30', '-fps_mode', 'cfr', '-r', '15', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', '-f', 'mp4', out + '.part']);
          let err = ''; p.stderr.on('data', (d) => { err += d; });
          p.on('close', (code) => { if (code === 0) { fs.renameSync(out + '.part', out); ok(); } else { try { fs.unlinkSync(out + '.part'); } catch (e) { /* */ } bad(new Error('Could not repair that recording: ' + err.trim().split('\n').pop())); } });
        });
      } else if (f.endsWith('.mp4') && !ss && !hevc && vc.tag === 'avc1' && acopy) fs.copyFileSync(f, out);   // already exactly what every browser plays
      else {
        const k0 = f.endsWith('.mp4') ? 0 : await this.firstKey(f), seek = k0 > 0.05 ? ['-ss', k0.toFixed(3)] : [];
        await new Promise((ok, bad) => {
          const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+genpts+discardcorrupt', '-i', f].concat(seek, ['-map', '0:v:0', '-map', '0:a:0?'], acopy ? ['-c', 'copy', '-bsf:a', 'aac_adtstoasc'] : ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k', '-ac', '1'], ['-avoid_negative_ts', 'make_zero', '-tag:v', vtag, '-movflags', '+faststart', '-f', 'mp4', out + '.part']), { stdio: ['ignore', 'ignore', 'pipe'] });
          let err = ''; p.stderr.on('data', (d) => { err += d; });
          p.on('close', (code) => { if (code === 0) { fs.renameSync(out + '.part', out); ok(); } else { try { fs.unlinkSync(out + '.part'); } catch (e) { /* */ } bad(new Error('Could not open that recording: ' + err.trim().split('\n').pop())); } });
        });
      }
      this.tidyCache(cdir);
    }
    return out;
  }
  // One still picture from the recording at an exact moment (for scrubbing and for showing history straight away).
  async frameAt(id, t) {
    t = +t; if (!t) throw new Error('No time');
    try { const root = this.recDir(), cn = !/^arch:/.test(String(id)) && this.fold(this.all().find((c) => c.id === id) || { name: '' }); const tb = root && cn && this.idx.thumbAt(root, cn, t); if (tb) return tb; } catch (e) { /* fall back to reading the video */ }   // 0.7.176: instant, from the thumbnail track
    let seg = null;
    [ymdOf(t), ymdOf(t - 864e5)].some((d) => { try { seg = this.recordings(id, d).find((r) => r.kind === 'rec' && r.start <= t && (r.end || r.start) > t); } catch (e) { /* no drive */ } return !!seg; });
    if (!seg) throw new Error('No video then');
    const f = this.safeFile(id, seg.file), off = Math.max(0, (t - seg.start) / 1000);
    this.frameCache = this.frameCache || new Map();
    const key = f + '@' + Math.floor(off * 2);
    if (this.frameCache.has(key)) return this.frameCache.get(key);
    const buf = await new Promise((ok, bad) => {
      // fast seek near the spot, then decode up to it exactly
      const pre = Math.max(0, off - 3), fine = off - pre;
      const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', pre.toFixed(2), '-i', f, '-ss', fine.toFixed(2), '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
      const parts = []; p.stdout.on('data', (d) => parts.push(d));
      const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 8000);
      p.on('close', () => { clearTimeout(to); const b = Buffer.concat(parts); if (b.length > 500) ok(b); else bad(new Error('No picture there')); });
    });
    if (this.frameCache.size > 120) this.frameCache.clear();
    this.frameCache.set(key, buf);
    return buf;
  }
  // Delete one file, or a whole day, for one camera (needs the "Delete recordings" permission).
  // 0.7.167 start again: delete every recording of one camera (or of all). Saved clips in "Exports" are kept. Recording restarts.
  wipe(id) {
    const list = id === 'all' ? this.all() : this.all().filter((c) => c.id === id); if (!list.length) throw new Error('Unknown camera');
    const root = this.recDir(); if (!root) throw new Error('No recording drive is set');
    let n = 0; const moves = [];
    list.forEach((c) => {
      this.stopRecorder(c.id, 'Footage deleted');
      // 0.7.244: delete in the background — removing weeks of footage from a network drive (NAS) one file at a time used to
      // freeze the whole hub until it finished. The folder is renamed first, so new recordings start in a clean folder at once.
      const dir = path.join(root, this.fold(c));
      const trash = path.join(root, '.deleting', safeName(c.name) + '-' + Date.now());
      moves.push(fs.promises.readdir(dir).then(async (L) => {
        await fs.promises.mkdir(trash, { recursive: true });
        for (const x of L) { if (x === 'Exports') continue; try { await fs.promises.rename(path.join(dir, x), path.join(trash, x)); } catch (e) { /* in use */ } }
        const t0 = Date.now();
        fs.promises.rm(trash, { recursive: true, force: true, maxRetries: 2 }).then(() => { console.log('[cameras] old footage of', c.name, 'deleted (' + Math.round((Date.now() - t0) / 1000) + ' s)'); this.usedAt = 0; this.emit('update'); }, (e) => console.log('[cameras] deleting old footage of', c.name, e.message));
      }).catch(() => { /* nothing there */ })); n++;
      this.idx.removeCam(this.fold(c)); try { this.idx.s && this.idx.s.pDelCam.run(this.fold(c)); this.idx.prot = null; } catch (e) { /* */ }
    });
    fs.promises.rm(path.join(this.dir, 'playcache'), { recursive: true, force: true }).catch(() => {});
    this.vc = new Map(); this.prep = new Map(); this.usedAt = 0;   // storage numbers are measured again on the next look
    Promise.all(moves).then(() => setTimeout(() => { this.syncRecorders(); this.usedAt = 0; this.emit('update'); }, 1500));   // recording starts again once the old footage is moved aside
    console.log('[cameras] recordings deleted for', id === 'all' ? 'all cameras' : list[0].name);
    return { ok: true, cameras: list.length, ids: list.map((c) => c.id) };
  }
  deleteRecordings(id, b) {
    let n = 0;
    const cnD = (() => { try { return path.basename(this.camDir(id).dir); } catch (e) { return ''; } })(), root0 = this.recDir();
    const gone = (rel) => { if (!cnD) return; this.idx.remove(cnD, rel); if (root0) this.idx.removePack(root0, cnD, rel); };
    if (b.file) { fs.unlinkSync(this.safeFile(id, String(b.file))); gone(String(b.file)); n = 1; }
    else if (b.day && /^\d{4}-\d{2}-\d{2}$/.test(b.day)) {
      const L = this.recordings(id, b.day).filter((r) => !r.live); L.forEach((r) => gone(r.file)); n = L.length;
      (async () => { for (const r of L) { try { await fs.promises.unlink(this.safeFile(id, r.file)); } catch (e) { /* in use */ } } this.usedAt = 0; this.emit('update'); })();   // 0.7.244: in the background
    } else throw new Error('Pick a file or a day');
    return { ok: true, deleted: n };
  }
  exportsDir(id) { const d = path.join(this.recDir() ? this.camDir(id).dir : path.join(this.dir, '..', 'clips'), 'Exports'); fs.mkdirSync(d, { recursive: true }); return d; }
  // Cut [start, end] (ms) out of the 24/7 recording into one MP4.
  exportRange(id, start, end, opts) {
    start = +start; end = +end; opts = opts || {};
    if (!(end > start)) throw new Error('Set an Out point after the In point');
    if (end - start > 6 * 3600e3) throw new Error('Exports are limited to 6 hours');
    const { cam, dir } = this.camDir(id);
    const days = new Set([ymdOf(start), ymdOf(end)]);
    let parts = [];
    days.forEach((d) => { parts = parts.concat(this.recordings(id, d).filter((r) => r.kind === 'rec' && r.end > start && r.start < end)); });
    parts.sort((a, b) => a.start - b.start);
    if (!parts.length) throw new Error('No recording covers that time');
    const list = parts.map((r, i) => {
      const lines = [`file '${this.safeFile(id, r.file).replace(/'/g, "'\\''")}'`];
      if (i === 0 && start > r.start) lines.push(`inpoint ${((start - r.start) / 1000).toFixed(2)}`);
      if (i === parts.length - 1 && end < r.end) lines.push(`outpoint ${((end - r.start) / 1000).toFixed(2)}`);
      return lines.join('\n');
    }).join('\n');
    const listFile = path.join(this.dir, `export-${Date.now()}.txt`);
    fs.writeFileSync(listFile, list + '\n');
    const t = new Date(start);
    const name = `${safeName(cam.name)} ${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}.${pad(t.getMinutes())}.${pad(t.getSeconds())}.mp4`;
    const out = path.join(this.exportsDir(id), name);
    // Burn the date, time and camera name into the picture (re-encodes the video); otherwise a quick copy.
    let args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', out];
    if (opts.stamp) {
      const font = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf', 'C:/Windows/Fonts/arialbd.ttf'].find((f) => { try { return fs.existsSync(f); } catch (e) { return false; } });
      const esc = (x) => String(x).replace(/\\/g, '\\\\').replace(/'/g, '\u2019').replace(/:/g, '\\:').replace(/%/g, '\\%');
      const ff = font ? `fontfile='${font.replace(/:/g, '\\:')}':` : '';
      const base = `${ff}fontcolor=white:fontsize=h/24:box=1:boxcolor=black@0.5:boxborderw=12`;
      const vf = `drawtext=${base}:x=w-tw-28:y=28:text='%{pts\\:localtime\\:${Math.floor(start / 1000)}\\:%m/%d/%Y %I\\\\\\:%M\\\\\\:%S %p}',` +
        `drawtext=${base}:x=28:y=28:text='${esc(cam.name)}'`;
      args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out];
    }
    return this.ff(args)
      .finally(() => fs.rmSync(listFile, { force: true }))
      .then(() => ({ file: path.relative(this.recDir() ? this.camDir(id).dir : path.join(this.dir, '..', 'clips'), out), name }));
  }
  // 0.7.204: a clip set — In/Out on one camera, then another (following someone through the house). Each part is
  // exported like any clip; copies go together in "Clip sets/<when> · N cameras/" with a list, plus one .zip to download.
  // 0.7.214 Follow: the recordings that cover [start, end] of one camera, as an ffmpeg concat list (+ where it really starts)
  rangeList(id, start, end) {
    const days = new Set([ymdOf(start), ymdOf(end)]); let parts = [];
    days.forEach((d) => { parts = parts.concat(this.recordings(id, d).filter((r) => r.kind === 'rec' && r.end > start && r.start < end)); });
    parts.sort((a, b) => a.start - b.start);
    if (!parts.length) return null;
    const list = parts.map((r, i) => {
      const lines = [`file '${this.safeFile(id, r.file).replace(/'/g, "'\\''")}'`];
      if (i === 0 && start > r.start) lines.push(`inpoint ${((start - r.start) / 1000).toFixed(2)}`);
      if (i === parts.length - 1 && end < r.end) lines.push(`outpoint ${((end - r.start) / 1000).toFixed(2)}`);
      return lines.join('\n');
    }).join('\n');
    const file = path.join(this.dir, `follow-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
    fs.writeFileSync(file, list + '\n');
    return { file, first: this.safeFile(id, parts[0].file), begins: Math.max(start, parts[0].start) };
  }
  hasAudio(file) {
    return new Promise((ok) => { const p = spawn(FFMPEG, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; p.stderr.on('data', (d) => { e += d; }); p.on('exit', () => ok(/Stream #.*Audio:/.test(e))); p.on('error', () => ok(false)); });
  }
  textStyle() {
    const font = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf', 'C:/Windows/Fonts/arialbd.ttf'].find((f) => { try { return fs.existsSync(f); } catch (e) { return false; } });
    return { ff: font ? `fontfile='${font.replace(/:/g, '\\:')}':` : '', esc: (x) => String(x).replace(/\\/g, '\\\\').replace(/'/g, '\u2019').replace(/:/g, '\\:').replace(/%/g, '\\%') };
  }
  clock(t) { return `%{pts\\:localtime\\:${Math.floor(t / 1000)}\\:%m/%d/%Y %I\\\\\\:%M\\\\\\:%S %p}`; }
  // One video that cuts from camera to camera: every part is made the same size (1920×1080, 20 fps, AAC — silence for
  // cameras without sound) with the camera's name and the time on it, then the parts are joined end to end.
  async followOne(parts, out) {
    const T = this.textStyle(), tmp = [], lists = [];
    try {
      for (let i = 0; i < parts.length; i++) {
        const x = parts[i], cam = this.all().find((c) => c.id === x.id); if (!cam) continue;
        const L = this.rangeList(x.id, +x.start, +x.end); if (!L) continue; lists.push(L.file);
        const base = `${T.ff}fontcolor=white:fontsize=40:box=1:boxcolor=black@0.5:boxborderw=12`;
        const vf = `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,fps=20,format=yuv420p,` +
          `drawtext=${base}:x=w-tw-28:y=28:text='${this.clock(L.begins)}',drawtext=${base}:x=28:y=28:text='${T.esc(cam.name)}'`;
        const au = await this.hasAudio(L.first), seg = path.join(path.dirname(out), `.part${i}-${Date.now()}.mp4`); tmp.push(seg);
        const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', L.file];
        if (!au) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono');
        args.push('-map', '0:v:0', '-map', au ? '0:a:0' : '1:a:0', '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-g', '40',
          '-c:a', 'aac', '-ar', '48000', '-ac', '1', '-b:a', '96k', '-t', ((+x.end - +x.start) / 1000).toFixed(2), '-video_track_timescale', '90000', '-f', 'mp4', seg);
        await this.ff(args);
      }
      if (!tmp.length) throw new Error('No recording covers those parts');
      const jl = path.join(this.dir, `follow-join-${Date.now()}.txt`); lists.push(jl);
      fs.writeFileSync(jl, tmp.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      await this.ff(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', jl, '-c', 'copy', '-movflags', '+faststart', out]);
    } finally { tmp.concat(lists).forEach((f) => fs.rmSync(f, { force: true })); }
  }
  // Side by side: every camera in the set in one frame for the whole span; the camera each part is on gets a coloured
  // frame while its part plays. No sound (several cameras at once).
  async followGrid(parts, out) {
    const t0 = Math.min.apply(null, parts.map((x) => +x.start)), t1 = Math.max.apply(null, parts.map((x) => +x.end));
    if (t1 - t0 > 3600e3) throw new Error('Side by side is limited to 1 hour — shorten the parts or pick One video');
    const ids = []; parts.forEach((x) => { if (ids.indexOf(x.id) < 0 && this.all().some((c) => c.id === x.id)) ids.push(x.id); });
    const n = ids.length; if (!n) throw new Error('None of those cameras are here any more');
    const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3, rows = Math.ceil(n / cols), W = Math.floor(1920 / cols / 2) * 2, H = Math.floor(W * 9 / 16 / 2) * 2;
    const T = this.textStyle(), base = `${T.ff}fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=8`, dur = ((t1 - t0) / 1000).toFixed(2), lists = [];
    const args = ['-hide_banner', '-loglevel', 'error', '-y'], fl = [];
    try {
      ids.forEach((id, i) => {
        const cam = this.all().find((c) => c.id === id), L = this.rangeList(id, t0, t1);
        if (L) { lists.push(L.file); args.push('-f', 'concat', '-safe', '0', '-i', L.file); }
        else args.push('-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=20:d=${dur}`);
        const late = L ? Math.max(0, (L.begins - t0) / 1000) : 0;
        const on = parts.filter((x) => x.id === id).map((x) => `between(t,${((x.start - t0) / 1000).toFixed(2)},${((x.end - t0) / 1000).toFixed(2)})`).join('+') || '0';
        fl.push(`[${i}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=20,setpts=PTS-STARTPTS` + (late > 0.05 ? `,tpad=start_duration=${late.toFixed(2)}:color=black` : '') +
          `,trim=duration=${dur},drawtext=${base}:fontsize=${Math.round(H / 16)}:x=14:y=14:text='${T.esc(cam.name)}',drawbox=c=0xff9f43:t=8:enable='${on}'[v${i}]`);
      });
      let layout = ids.map((_, i) => `${(i % cols) * W}_${Math.floor(i / cols) * H}`).join('|'), last = `v`;
      if (n === 1) fl.push(`[v0]null[v]`); else fl.push(ids.map((_, i) => `[v${i}]`).join('') + `xstack=inputs=${n}:layout=${layout}:fill=black[v]`);
      fl.push(`[${last}]drawtext=${base}:fontsize=${Math.round(H / 14)}:x=(w-tw)/2:y=h-th-20:text='${this.clock(t0)}',format=yuv420p[o]`);
      args.push('-filter_complex', fl.join(';'), '-map', '[o]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-t', dur, '-movflags', '+faststart', out);
      void rows; await this.ff(args);
    } finally { lists.forEach((f) => fs.rmSync(f, { force: true })); }
  }
  async exportSet(parts, opts) {
    parts = (parts || []).filter((x) => x && x.id && +x.end > +x.start).slice(0, 40); opts = opts || {};
    if (!parts.length) throw new Error('Mark at least one In and Out first');
    parts.sort((x, y) => x.start - y.start);
    const root = this.recDir(); if (!root) throw new Error('Choose a recording drive first');
    const t0 = new Date(parts[0].start), stamp = `${t0.getFullYear()}-${pad(t0.getMonth() + 1)}-${pad(t0.getDate())} ${pad(t0.getHours())}.${pad(t0.getMinutes())}.${pad(t0.getSeconds())}`;
    const camsN = new Set(parts.map((x) => x.id)).size, setName = `${stamp} · ${camsN} camera${camsN === 1 ? '' : 's'}`;
    if (opts.join === 'one' || opts.join === 'grid') {   // 0.7.214 Follow: one video file
      const base = path.join(root, 'Clip sets'); fs.mkdirSync(base, { recursive: true });
      const file = `${stamp} · Follow · ${camsN} camera${camsN === 1 ? '' : 's'}${opts.join === 'grid' ? ' · side by side' : ''}.mp4`;
      const out = path.join(base, file);
      try { if (opts.join === 'one') await this.followOne(parts, out); else await this.followGrid(parts, out); }
      catch (e) { fs.rmSync(out, { force: true }); throw e; }
      return { name: file, zip: file, count: parts.length, file: true };
    }
    const dir = path.join(root, 'Clip sets', setName); fs.mkdirSync(dir, { recursive: true });
    const lines = [], files = [];
    for (let i = 0; i < parts.length; i++) {
      const x = parts[i], cam = this.all().find((c) => c.id === x.id); if (!cam) continue;
      const r = await this.exportRange(x.id, +x.start, +x.end, { stamp: !!opts.stamp });
      const src = path.join(this.exportsDir(x.id), r.name), dst = path.join(dir, pad(i + 1) + ' ' + r.name);
      try { fs.linkSync(src, dst); } catch (e) { fs.copyFileSync(src, dst); }
      files.push(dst);
      const hm = (t) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      lines.push(`${pad(i + 1)}. ${cam.name}: ${hm(+x.start)} – ${hm(+x.end)}${x.note ? ' — ' + x.note : ''}`);
    }
    if (!files.length) throw new Error('None of those cameras are here any more');
    const list = path.join(dir, '00 What is in this set.txt');
    fs.writeFileSync(list, `Valu Dash clip set — ${new Date(parts[0].start).toDateString()}\r\n\r\n` + lines.join('\r\n') + '\r\n');
    const zip = path.join(root, 'Clip sets', setName + '.zip');
    await zipStore([list].concat(files), zip);
    return { name: setName, zip: setName + '.zip', count: files.length };
  }
  setZipPath(name) {
    const root = this.recDir(); if (!root) throw new Error('No recording drive');
    const base = path.join(root, 'Clip sets'), f = path.resolve(base, String(name || ''));
    if (!f.startsWith(path.resolve(base) + path.sep) || path.dirname(f) !== path.resolve(base) || !/\.(zip|mp4)$/.test(f) || !fs.existsSync(f)) throw new Error('Not found');
    return f;
  }
  ff(args) {
    return new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
      p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
      p.on('exit', (c) => (c ? reject(new Error(err.trim().split('\n').pop() || 'ffmpeg failed')) : resolve()));
    });
  }
  // Live clip: press In to start capturing the live stream, Out to stop and save an MP4.
  async clipStart(id) {
    const cam = this.all().find((c) => c.id === id); if (!cam) throw new Error('Unknown camera');
    if (cam.kind === 'ring' && !this.isFast(id)) { const l = this.live.get(id) || {}; l.until = Date.now() + 30 * 60e3; this.live.set(id, l); await this.ensureRing(id); }
    this.clips = this.clips || new Map();
    const cid = Date.now().toString(36), tmp = path.join(this.dir, `clip-${cid}.ts`);
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', RTSP + cam.stream, '-map', '0', '-c', 'copy', '-f', 'mpegts', tmp], { stdio: ['pipe', 'ignore', 'ignore'] });
    this.clips.set(cid, { id, cam, p, tmp, start: Date.now() });
    setTimeout(() => { if (this.clips.has(cid)) this.clipStop(cid).catch(() => {}); }, 30 * 60e3);   // 30-minute limit
    return { clipId: cid, start: Date.now() };
  }
  async clipStop(cid) {
    const c = this.clips && this.clips.get(cid); if (!c) throw new Error('That clip already ended');
    this.clips.delete(cid);
    await new Promise((r) => { c.p.on('exit', r); try { c.p.stdin.write('q'); } catch (e) { c.p.kill('SIGINT'); } setTimeout(() => c.p.kill('SIGKILL'), 4000); });
    if (!fs.existsSync(c.tmp) || fs.statSync(c.tmp).size < 1000) { fs.rmSync(c.tmp, { force: true }); throw new Error('No video came through — try again once the live view is playing'); }
    const t = new Date(c.start);
    const name = `${safeName(c.cam.name)} clip ${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}.${pad(t.getMinutes())}.${pad(t.getSeconds())}.mp4`;
    const dir = this.exportsDir(c.id), out = path.join(dir, name);
    await this.ff(['-hide_banner', '-loglevel', 'error', '-y', '-i', c.tmp, '-c', 'copy', '-movflags', '+faststart', out]).finally(() => fs.rmSync(c.tmp, { force: true }));
    return { file: path.relative(this.recDir() ? this.camDir(c.id).dir : path.join(this.dir, '..', 'clips'), out), name };
  }
  download(id, rel, res) {
    const base = this.recDir() ? this.camDir(id).dir : path.join(this.dir, '..', 'clips');
    const f = path.normalize(path.join(base, rel));
    if (!f.startsWith(base + path.sep) || !fs.existsSync(f)) throw new Error('File not found');
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(f).size, 'Content-Disposition': `attachment; filename="${path.basename(f).replace(/"/g, '')}"` });
    fs.createReadStream(f).pipe(res);
  }

  // Battery Ring cameras: save Ring's own event clips (needs a Ring subscription).
  onRingEvent(e) {
    if (/^(person|package)$/.test(e.kind)) return;   // the motion event already saved the clip
    const cam = this.all().find((c) => c.id === e.cam), dir = this.recDir();
    if (!cam || !cam.clips || !dir) return;
    setTimeout(async () => {
      try {
        const evs = await this.ring.recentEvents(cam.id, 5);
        const ev = evs.find((x) => Math.abs(new Date(x.created_at).getTime() - e.t) < 120e3) || evs[0];
        if (!ev) return;
        const url = await this.ring.clipUrl(cam.id, ev.ding_id_str || String(ev.ding_id));
        const r = await fetch(url); if (!r.ok) { try { await r.arrayBuffer(); } catch (e2) { /* */ } return; }
        const t = new Date(e.t);
        const out = path.join(dir, this.fold(cam), dayFolder(ymdOf(e.t)), 'clips');
        fs.mkdirSync(out, { recursive: true });
        const fp = path.join(out, `${pad(t.getHours())}-${pad(t.getMinutes())}-${pad(t.getSeconds())}-${e.kind}.mp4`);
        fs.writeFileSync(fp, Buffer.from(await r.arrayBuffer()));
        this.emit('filed', { cam: cam.id, camName: this.fold(cam), file: fp, t: e.t, rel: path.relative(dir, fp), event: true });
      } catch (err) { /* clip not ready or no subscription */ }
    }, 90e3);
  }

  status() {
    const rec = this.cfg.recording, dir = this.recDir();
    let free = 0, total = 0;
    if (dir) { try { const s = fs.statfsSync(rec.path); free = s.bavail * s.bsize; total = s.blocks * s.bsize; } catch (e) { /* drive missing */ } }
    const now = Date.now();
    if (dir && (!this.usedAt || now - this.usedAt > 60e3)) {
      this.usedAt = now; const fl = this.listFiles();
      this.usedBytes = fl.reduce((a, f) => a + f.size, 0);
      this.perDay = fl.filter((f) => f.t > now - 864e5).reduce((a, f) => a + f.size, 0);
      this.oldest = fl.length ? fl[0].t : 0;
    }
    const recCount = this.all().filter((c) => c.record).length;
    const cap = rec.maxGB > 0 ? Math.min(rec.maxGB * 1e9, total * rec.maxPercent / 100) : total * rec.maxPercent / 100;
    const perDay = this.perDay > 1e9 ? this.perDay : recCount * 18e9;          // ~18 GB a day per 1080p camera until we've measured
    return {
      engine: this.engine, brands: BRANDS, webrtcPort: this.webrtcPort, local: !!process.env.VALU_LOCAL, ringFast: 0,
      recording: Object.assign({}, rec, {
        free, total, used: dir ? this.usedBytes || 0 : 0, ok: !!dir && total > 0, cap, perDay, recCount,
        reach: Math.min(cap, (dir ? this.usedBytes || 0 : 0) + free), holdsDays: perDay ? Math.floor(Math.min(cap, (dir ? this.usedBytes || 0 : 0) + free) / perDay) : 0,   // 0.7.202: other files on the drive can leave less room than the space given index: this.idx.info(), protectedBytes: (() => { try { return this.protectList().reduce((x, p) => x + p.bytes, 0); } catch (e) { return 0; } })(), oldest: this.oldest || 0, looping: !!this.loopingSince, loopingSince: this.loopingSince || 0
      })
    };
  }
}

CameraService.dayFolder = dayFolder; CameraService.hourFolder = hourFolder; CameraService.pieceName = pieceName; CameraService.timeOfPath = timeOfPath; CameraService.endOfPath = endOfPath; CameraService.ymdOf = ymdOf; CameraService.safeName = safeName;
module.exports = CameraService;
