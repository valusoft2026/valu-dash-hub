// Valu Dash AI: on-hub object detection and smart search (no cloud).
// Watches each recording camera at 1 frame a second, skips frames with no motion, and runs YOLOX-tiny
// (Apache-2.0) on the rest. New people, vehicles, animals and packages become events with a picture,
// a colour and a box, which the Search tab finds with plain words ("red car last night").
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const Cams = require('./cameras');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const RTSP = 'rtsp://127.0.0.1:' + (+process.env.G2R_RTSP_PORT || 47831) + '/';
const S = 416;                      // model input size
const MODEL = process.env.VALU_MODEL || path.join(__dirname, '..', 'models', 'yolox_tiny.onnx');

// COCO classes we care about -> group
const CLASSES = { 0: 'person', 1: 'bicycle', 2: 'car', 3: 'motorcycle', 5: 'bus', 7: 'truck', 14: 'bird', 15: 'cat', 16: 'dog', 17: 'horse', 18: 'sheep', 19: 'cow', 24: 'backpack', 26: 'handbag', 28: 'suitcase' };
const GROUP = { person: 'person', bicycle: 'vehicle', car: 'vehicle', motorcycle: 'vehicle', bus: 'vehicle', truck: 'vehicle', bird: 'animal', cat: 'animal', dog: 'animal', horse: 'animal', sheep: 'animal', cow: 'animal', backpack: 'package', handbag: 'package', suitcase: 'package' };
const MIN_SCORE = { person: 0.55, vehicle: 0.55, animal: 0.5, package: 0.5 };

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i || 1);
}
// Name the main colour of a box (BGR frame, 416 wide).
function colorName(frame, box) {
  let r = 0, g = 0, b = 0, n = 0;
  const x1 = Math.max(0, Math.round(box[0] + (box[2] - box[0]) * 0.2)), x2 = Math.min(S - 1, Math.round(box[2] - (box[2] - box[0]) * 0.2));
  const y1 = Math.max(0, Math.round(box[1] + (box[3] - box[1]) * 0.2)), y2 = Math.min(S - 1, Math.round(box[3] - (box[3] - box[1]) * 0.3));
  for (let y = y1; y <= y2; y += 2) for (let x = x1; x <= x2; x += 2) { const i = (y * S + x) * 3; b += frame[i]; g += frame[i + 1]; r += frame[i + 2]; n++; }
  if (!n) return '';
  r /= n; g /= n; b /= n;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, sat = mx === mn ? 0 : (mx - mn) / (l > 127 ? 510 - mx - mn : mx + mn);
  if (sat < 0.18 || mx - mn < 22) return l > 185 ? 'white' : l < 60 ? 'black' : l > 120 ? 'silver' : 'gray';
  let h = mx === r ? (g - b) / (mx - mn) : mx === g ? 2 + (b - r) / (mx - mn) : 4 + (r - g) / (mx - mn);
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 340) return l < 90 ? 'brown' : 'red';
  if (h < 40) return l < 110 ? 'brown' : 'orange';
  if (h < 70) return 'yellow';
  if (h < 165) return 'green';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}

class AIService extends EventEmitter {
  constructor(store, cams, ring, opts) {
    super();
    this.store = store; this.cams = cams; this.ring = ring;
    this.dataDir = path.join(opts.dataDir, 'events');
    fs.mkdirSync(path.join(this.dataDir, 'pics'), { recursive: true });
    this.watch = new Map();
    this.status = { mode: 'starting', message: 'Loading the AI model…', cameras: 0, fps: 0 };
    this.queue = Promise.resolve(); this.busy = 0; this.inferMs = 0;
    ring.on('event', (e) => this.onRing(e).catch(() => {}));
    setInterval(() => this.sync(), 20e3);
    setInterval(() => this.prune(), 6 * 3600e3);
    setTimeout(() => this.warmSums(), 60e3); setInterval(() => this.warmSums(), 6 * 3600e3);
  }
  get enabled() { return this.store.config.aiEnabled !== false; }

  async start() {
    if (!this.enabled) { this.status = { mode: 'off', message: 'Detection is turned off' }; return; }
    try {
      if (!fs.existsSync(MODEL)) throw new Error('The detection model is missing from this build');
      const ort = require('onnxruntime-node');
      this.ort = ort;
      this.session = await ort.InferenceSession.create(MODEL, { intraOpNumThreads: Math.max(1, Math.min(4, require('os').cpus().length - 1)) });
      this.status = { mode: 'live', message: 'Watching for people, vehicles, animals and packages' };
    } catch (e) {
      this.status = { mode: 'error', message: 'AI unavailable: ' + e.message };
    }
    this.sync(); this.emit('update');
  }
  setEnabled(on) {
    this.store.saveConfig({ aiEnabled: !!on });
    if (!on) { this.watch.forEach((w, id) => this.stopWatch(id)); this.status = { mode: 'off', message: 'Detection is turned off' }; this.emit('update'); return; }
    if (!this.session) return this.start();
    this.status = { mode: 'live', message: 'Watching for people, vehicles, animals and packages' }; this.sync(); this.emit('update');
  }

  // Watch every camera that records 24/7 (its stream is always up) and has detection on.
  sync() {
    if (!this.session || !this.enabled) return;
    const want = new Set(this.cams.all().filter((c) => c.record && c.detect && this.cams.recs.get(c.id) && this.cams.recs.get(c.id).proc).map((c) => c.id));
    want.forEach((id) => { if (!this.watch.has(id)) this.startWatch(id); });
    this.watch.forEach((w, id) => { if (!want.has(id)) this.stopWatch(id); });
    this.status.cameras = this.watch.size;
  }
  startWatch(id) {
    const cam = this.cams.all().find((c) => c.id === id); if (!cam) return;
    const w = { id, name: cam.name, tracks: [], prev: null, n: 0, aspect: 9 / 16, buf: Buffer.alloc(0), lastEvent: {} };
    const p = spawn(FFMPEG, ['-hide_banner', '-nostats', '-fflags', 'nobuffer', '-flags', 'low_delay', '-rtsp_transport', 'tcp', '-i', RTSP + cam.stream, '-an',
      '-vf', `fps=2,scale=${S}:${S}:force_original_aspect_ratio=decrease,pad=${S}:${S}:0:0:color=0x727272`,
      '-f', 'rawvideo', '-pix_fmt', 'bgr24', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    w.proc = p;
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); const m = /Video:.*?(\d{3,5})x(\d{3,5})/.exec(err); if (m) w.aspect = +m[2] / +m[1]; });
    p.stdout.on('data', (d) => {
      w.buf = Buffer.concat([w.buf, d]);
      const size = S * S * 3;
      while (w.buf.length >= size) { const f = w.buf.subarray(0, size); w.buf = w.buf.subarray(size); this.onFrame(w, Buffer.from(f)); }
    });
    p.on('exit', () => { if (this.watch.get(id) === w) { this.watch.delete(id); setTimeout(() => this.sync(), 5000); } });
    this.watch.set(id, w);
  }
  stopWatch(id) { const w = this.watch.get(id); this.watch.delete(id); if (w && w.proc) w.proc.kill('SIGKILL'); }

  // Motion gate: compare a coarse grey grid with the last frame.
  motion(w, f) {
    const g = new Uint8Array(32 * 32), h = Math.round(S * Math.min(1, w.aspect));
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) { const i = ((Math.floor(y * h / 32)) * S + Math.floor(x * S / 32)) * 3; g[y * 32 + x] = (f[i] + f[i + 1] * 2 + f[i + 2]) >> 2; }
    let changed = 0;
    if (w.prev) for (let i = 0; i < g.length; i++) if (Math.abs(g[i] - w.prev[i]) > 18) changed++;
    w.prev = g;
    return changed > 6;
  }
  onFrame(w, f) {
    w.n++;
    const moving = this.motion(w, f);
    if (!moving && w.n % 60) return;                 // still scene: check only every 30 s (2 frames a second)
    if (this.busy > 3) return;                       // CPU is behind: drop frames instead of piling up
    this.busy++;
    const at = Date.now();                           // when this frame was seen, before the detector's own delay
    this.queue = this.queue.then(() => this.infer(f)).then(async (dets) => { dets = this.filter(w, f, dets); dets = await this.checkPackages(w, f, dets); this.pathAdd(w, dets, at); this.leftBehind(w, f, dets, moving); return this.track(w, f, dets); }).catch(() => {}).finally(() => { this.busy--; });
  }
  async infer(f) {
    const t0 = Date.now(), data = new Float32Array(3 * S * S);
    for (let i = 0, n = S * S; i < n; i++) { data[i] = f[i * 3]; data[n + i] = f[i * 3 + 1]; data[2 * n + i] = f[i * 3 + 2]; }   // BGR planes, 0–255 (YOLOX)
    const out = await this.session.run({ images: new this.ort.Tensor('float32', data, [1, 3, S, S]) });
    const o = out.output.data, dims = out.output.dims, rows = dims[1], cols = dims[2];
    const dets = [];
    let r = 0;
    [8, 16, 32].forEach((st) => {
      const g = S / st;
      for (let gy = 0; gy < g; gy++) for (let gx = 0; gx < g; gx++, r++) {
        const k = r * cols, obj = o[k + 4]; if (obj < 0.3) continue;
        let best = -1, bs = 0;
        for (const c in CLASSES) { const sc = obj * o[k + 5 + +c]; if (sc > bs) { bs = sc; best = +c; } }
        if (best < 0) continue;
        const label = CLASSES[best], grp = GROUP[label]; if (bs < MIN_SCORE[grp]) continue;
        const cx = (o[k] + gx) * st, cy = (o[k + 1] + gy) * st, bw = Math.exp(o[k + 2]) * st, bh = Math.exp(o[k + 3]) * st;
        dets.push({ label, group: grp, score: bs, box: [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2] });
      }
    });
    if (r !== rows) { /* unexpected model layout */ }
    dets.sort((a, b) => b.score - a.score);
    const keep = [];
    dets.forEach((d) => { if (!keep.some((k) => k.group === d.group && iou(k.box, d.box) > 0.45)) keep.push(d); });
    this.inferMs = this.inferMs ? this.inferMs * 0.9 + (Date.now() - t0) * 0.1 : Date.now() - t0;
    return keep;
  }
  // ---------- packages ----------
  // The detector was never taught "cardboard box", so packages are found two ways:
  //  1. it sees a bag/case-like thing → CLIP double-checks it really looks like a package (not a backpack someone wears)
  //  2. left behind: someone walks up, leaves, and something new stays where they were → CLIP checks it
  pkgOn() { return this.store.config.aiPackages !== false; }
  rgba(f, aspect) { const h = Math.round(S * Math.min(1, aspect)), out = new Uint8Array(S * h * 4); for (let i = 0; i < S * h; i++) { out[i * 4] = f[i * 3 + 2]; out[i * 4 + 1] = f[i * 3 + 1]; out[i * 4 + 2] = f[i * 3]; out[i * 4 + 3] = 255; } return { width: S, height: h, data: out }; }
  async checkPackages(w, f, dets) {
    const pk = dets.filter((d) => d.group === 'package'); if (!pk.length) return dets;
    if (!this.clip || !this.clip.ready()) return dets;
    const img = this.rgba(f, w.aspect), h = S * Math.min(1, w.aspect), people = dets.filter((d) => d.group === 'person');
    const keep = [];
    for (const d of dets) {
      if (d.group !== 'package') { keep.push(d); continue; }
      if (people.some((p) => iou(p.box, d.box) > 0.05 && d.box[1] > p.box[1] && d.box[3] < p.box[3] + 10)) continue;   // carried by someone
      const sc = await this.clip.packageScore(img, [d.box[0] / S, d.box[1] / h, d.box[2] / S, d.box[3] / h]).catch(() => null);
      if (sc == null || sc >= 0.5) { d.label = 'package'; keep.push(d); }
    }
    return keep;
  }
  grid64(w, f) {
    const g = new Uint8Array(64 * 64), h = Math.round(S * Math.min(1, w.aspect));
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) { const i = ((Math.floor((y + 0.5) * h / 64)) * S + Math.floor((x + 0.5) * S / 64)) * 3; g[y * 64 + x] = (f[i] + f[i + 1] * 2 + f[i + 2]) >> 2; }
    return g;
  }
  leftBehind(w, f, dets, moving) {
    if (!this.pkgOn()) return;
    const now = Date.now(), g = this.grid64(w, f), person = dets.filter((d) => d.group === 'person');
    const L = w.lb || (w.lb = { bg: null, visit: null, cand: null });
    if (person.length) {
      if (!L.visit) L.visit = { start: now, before: L.bg ? Uint8Array.from(L.bg) : null, area: null };
      L.visit.last = now;
      person.forEach((p) => { const a = L.visit.area; L.visit.area = a ? [Math.min(a[0], p.box[0]), Math.min(a[1], p.box[1]), Math.max(a[2], p.box[2]), Math.max(a[3], p.box[3])] : p.box.slice(); });
      L.cand = null; return;
    }
    // nobody here: slowly learn the empty scene
    if (!L.visit && !moving) { if (!L.bg) L.bg = Uint8Array.from(g); else for (let i = 0; i < g.length; i++) L.bg[i] = (L.bg[i] * 7 + g[i]) >> 3; }
    if (L.visit && now - L.visit.last > 6000 && !moving) {
      const V = L.visit; L.visit = null;
      if (!V.before || now - V.start > 20 * 60e3) { L.bg = Uint8Array.from(g); return; }
      const box = this.newThing(w, V.before, g, V.area);
      L.bg = Uint8Array.from(g);
      if (box) L.cand = { box, t: now, g: Uint8Array.from(g) };
      return;
    }
    // a candidate must still be there, unchanged, 15 seconds later
    if (L.cand && now - L.cand.t > 15000 && !moving) {
      const c = L.cand; L.cand = null;
      const cells = this.cellsIn(c.box, w); let same = 0; cells.forEach((i) => { if (Math.abs(g[i] - c.g[i]) < 14) same++; });
      if (cells.length && same / cells.length > 0.8) this.reportLeft(w, f, c.box).catch(() => {});
    }
  }
  cellsIn(box, w) { const h = S * Math.min(1, w.aspect), out = []; const x1 = Math.floor(box[0] / S * 64), x2 = Math.ceil(box[2] / S * 64), y1 = Math.floor(box[1] / h * 64), y2 = Math.ceil(box[3] / h * 64); for (let y = Math.max(0, y1); y < Math.min(64, y2); y++) for (let x = Math.max(0, x1); x < Math.min(64, x2); x++) out.push(y * 64 + x); return out; }
  // The biggest compact patch that changed between "before they came" and "after they left", near where they stood
  newThing(w, before, after, area) {
    const h = S * Math.min(1, w.aspect), diff = new Uint8Array(4096); let total = 0;
    for (let i = 0; i < 4096; i++) if (Math.abs(after[i] - before[i]) > 26) { diff[i] = 1; total++; }
    if (total > 4096 * 0.3 || total < 4) return null;               // lighting changed, or nothing did
    const seen = new Uint8Array(4096); let best = null;
    for (let i = 0; i < 4096; i++) {
      if (!diff[i] || seen[i]) continue;
      const st = [i]; seen[i] = 1; let n = 0, x1 = 64, y1 = 64, x2 = 0, y2 = 0;
      while (st.length) { const k = st.pop(), x = k % 64, y = (k / 64) | 0; n++; x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
        [k - 1, k + 1, k - 64, k + 64].forEach((j) => { if (j >= 0 && j < 4096 && !seen[j] && diff[j] && Math.abs((j % 64) - x) <= 1) { seen[j] = 1; st.push(j); } }); }
      const bw = x2 - x1 + 1, bh = y2 - y1 + 1, fill = n / (bw * bh);
      if (n < 4 || n > 4096 * 0.08 || fill < 0.35 || bw > 30 || bh > 30) continue;
      if (!best || n > best.n) best = { n, b: [x1 * S / 64, y1 * h / 64, (x2 + 1) * S / 64, (y2 + 1) * h / 64] };
    }
    if (!best) return null;
    if (area) { const a = [area[0] - 40, area[1] - 20, area[2] + 40, area[3] + 40]; if (best.b[2] < a[0] || best.b[0] > a[2] || best.b[3] < a[1] || best.b[1] > a[3]) return null; }
    return best.b;
  }
  async reportLeft(w, f, box) {
    const h = S * Math.min(1, w.aspect), nb = [box[0] / S, box[1] / h, box[2] / S, box[3] / h].map((v) => Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)));
    if (this.clip && this.clip.ready()) { const sc = await this.clip.packageScore(this.rgba(f, w.aspect), nb).catch(() => null); if (sc != null && sc < 0.45) return; }
    const now = Date.now(); if (now - (w.lastEvent.package || 0) < 60e3) return; w.lastEvent.package = now;
    this.log({ cam: w.id, label: 'package', group: 'package', score: 0.8, box: nb, color: colorName(f, box), count: 1, how: 'left' }, this.jpeg(f, w.aspect));
  }
  // Fewer false alarms: stricter at night (grey IR picture), skip spots you marked "not a person",
  // and learn things that never move (an umbrella, a statue, a parked bike) and stop reporting them.
  filter(w, f, dets) {
    if (!dets.length) return dets;
    const h = S * Math.min(1, w.aspect), now = Date.now();
    let sat = 0, n = 0; for (let i = 0; i < S * h; i += 97) { const b = f[i * 3], g = f[i * 3 + 1], r = f[i * 3 + 2]; sat += Math.max(r, g, b) - Math.min(r, g, b); n++; }
    const night = n && sat / n < 8;
    const ign = ((this.store.config.aiIgnore || {})[w.id] || []);
    // 0.7.210: an indoor camera never sees a vehicle (a monitor arm or a chair was called a car). Set per camera
    // (Settings → Cameras: "Indoors"); not set yet → guessed from the name (office, kitchen, living room… but not garage).
    const indoor = this.cams.indoor ? this.cams.indoor(w.id) : false;
    if (indoor) dets = dets.filter((d) => d.group !== 'vehicle');
    const norm = (b) => [b[0] / S, b[1] / h, b[2] / S, b[3] / h];
    w.statics = (w.statics || []).filter((x) => now - x.last < 5 * 60e3);
    return dets.filter((d) => {
      if (night && d.score < MIN_SCORE[d.group] + 0.12) return false;
      const nb = norm(d.box);
      if (ign.some((x) => (!x.group || x.group === d.group) && iou(x.box, nb) > 0.45)) return false;
      let st = w.statics.find((x) => x.group === d.group && iou(x.box, d.box) > 0.8);
      if (!st) { w.statics.push({ group: d.group, box: d.box, since: now, last: now }); return true; }
      st.last = now;
      return now - st.since < 90e3;                     // still in exactly the same spot for 1½ minutes: part of the scenery
    });
  }
  ignore(cam, box, group) {
    const all = Object.assign({}, this.store.config.aiIgnore || {}), l = (all[cam] || []).slice(-49);
    l.push({ box: box.map((v) => Math.max(0, Math.min(1, +v || 0))), group: group || null, at: Date.now() });
    all[cam] = l; this.store.saveConfig({ aiIgnore: all }); return { ok: true, count: l.length };
  }
  ignoreClear(cam) { const all = Object.assign({}, this.store.config.aiIgnore || {}); delete all[cam]; this.store.saveConfig({ aiIgnore: all }); return { ok: true }; }
  // Where each thing was, frame by frame (about once a second while something moves), so playback can
  // draw a box that follows it. One small line per frame in paths-YYYY-MM-DD.jsonl.
  pathAdd(w, dets, at) {
    if (!dets || !dets.length) return;
    const h = S * Math.min(1, w.aspect), r = (v) => Math.max(0, Math.min(1, Math.round(v * 1000) / 1000));
    const d = dets.slice(0, 8).map((x) => [x.group, r(x.box[0] / S), r(x.box[1] / h), r(x.box[2] / S), r(x.box[3] / h)]);
    (this.pathBuf = this.pathBuf || []).push(JSON.stringify({ t: at, c: w.id, d }));
    if (!this.pathT) this.pathT = setTimeout(() => this.pathFlush(), 5000);
  }
  pathFlush() {
    this.pathT = null; const buf = this.pathBuf || []; this.pathBuf = []; if (!buf.length) return;
    fs.appendFile(path.join(this.dataDir, 'paths-' + Cams.ymdOf(Date.now()) + '.jsonl'), buf.join('\n') + '\n', () => {});
  }
  paths(q) {
    const cam = String(q.cam || ''), from = +q.from || 0, to = Math.min(+q.to || 0, from + 15 * 60e3), out = [];
    if (!cam || !from || to <= from) return { frames: [] };
    const days = Array.from(new Set([Cams.ymdOf(from), Cams.ymdOf(to), Cams.ymdOf(to + 864e5)]));
    days.forEach((day) => {
      let txt = ''; try { txt = fs.readFileSync(path.join(this.dataDir, 'paths-' + day + '.jsonl'), 'utf8'); } catch (e) { return; }
      txt.split('\n').forEach((ln) => { if (!ln || ln.indexOf('"c":' + JSON.stringify(cam)) < 0) return; try { const o = JSON.parse(ln); if (o.c === cam && o.t >= from && o.t <= to) out.push([o.t, o.d]); } catch (e) { /* torn line */ } });
    });
    (this.pathBuf || []).forEach((ln) => { try { const o = JSON.parse(ln); if (o.c === cam && o.t >= from && o.t <= to) out.push([o.t, o.d]); } catch (e) { /* skip */ } });
    out.sort((a, b) => a[0] - b[0]);
    return { frames: out.slice(0, 2000) };
  }
  // Only report things that are new: a parked car or a sleeping dog is reported once, not every second.
  track(w, f, dets) {
    const now = Date.now();
    w.tracks = w.tracks.filter((t) => now - t.seen < 10 * 60e3);
    const fresh = [];
    dets.forEach((d) => {
      const t = w.tracks.find((x) => x.group === d.group && iou(x.box, d.box) > 0.3);
      if (t) { t.box = d.box; t.seen = now; t.hits = (t.hits || 1) + 1; if (t.hits === 2 && !t.told) { t.told = true; fresh.push(d); } return; }
      w.tracks.push({ group: d.group, box: d.box, seen: now, hits: 1 });   // seen once: wait for a second sighting before calling it
    });
    if (!fresh.length) return;
    const byGroup = {};
    fresh.forEach((d) => { if (!byGroup[d.group] || byGroup[d.group].score < d.score) byGroup[d.group] = d; });
    Object.keys(byGroup).forEach((g) => {
      if (now - (w.lastEvent[g] || 0) < 20e3) return;      // one event per kind per 20 s per camera
      w.lastEvent[g] = now;
      const d = byGroup[g], h = S * Math.min(1, w.aspect);
      const box = [d.box[0] / S, d.box[1] / h, d.box[2] / S, d.box[3] / h].map((v) => Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)));
      this.log({ cam: w.id, label: d.label, group: g, score: Math.round(d.score * 100) / 100, box, color: colorName(f, d.box), count: fresh.filter((x) => x.group === g).length }, this.jpeg(f, w.aspect));
    });
  }
  jpeg(f, aspect) {
    try {
      const jpeg = require('jpeg-js'), h = Math.round(S * Math.min(1, aspect)), rgba = Buffer.alloc(S * h * 4);
      for (let i = 0; i < S * h; i++) { rgba[i * 4] = f[i * 3 + 2]; rgba[i * 4 + 1] = f[i * 3 + 1]; rgba[i * 4 + 2] = f[i * 3]; rgba[i * 4 + 3] = 255; }
      return jpeg.encode({ data: rgba, width: S, height: h }, 72).data;
    } catch (e) { return null; }
  }

  // ---------- event store: one JSON line per event, one file per day ----------
  log(ev, pic) {
    const t = ev.t || Date.now(), day = Cams.ymdOf(t), cam = this.cams.all().find((c) => c.id === ev.cam);
    Object.assign(ev, { id: t.toString(36) + crypto.randomBytes(3).toString('hex'), t, camName: cam ? cam.name : ev.cam });
    if (pic) {
      const dir = path.join(this.dataDir, 'pics', day); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, ev.id + '.jpg'), pic); ev.pic = true;
    }
    fs.appendFileSync(path.join(this.dataDir, day + '.jsonl'), JSON.stringify(ev) + '\n');
    const sm = this.sums && this.sums.get(day); if (sm) this.addSum(sm, ev);   // keep today's report counts up to date as events arrive
    this.emit('event', ev);
  }
  async onRing(e) {
    let pic = null;
    try { await new Promise((r) => setTimeout(r, 2500)); pic = (await this.cams.snapshot(e.cam)).buf; } catch (er) { /* no picture */ }
    const g = e.kind === 'ding' ? 'doorbell' : /^(person|package)$/.test(e.kind) ? e.kind : 'motion';
    this.log({ cam: e.cam, label: g, group: g, source: 'ring', t: e.t }, pic);
  }
  readDay(day) {
    try { return fs.readFileSync(path.join(this.dataDir, day + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; }
  }
  dayEvents(day) { return this.readDay(day); }
  // 0.7.203: smart search's second look corrected what a sighting was (e.g. "person" → a dog)
  relabel(id, t, group, label) {
    const day = Cams.ymdOf(t), f = path.join(this.dataDir, day + '.jsonl');
    try {
      let hit = false; const out = fs.readFileSync(f, 'utf8').split('\n').map((l) => { if (!l || l.indexOf(id) < 0) return l; try { const e = JSON.parse(l); if (e.id !== id) return l; hit = true; e.was = e.was || e.group; e.group = group; e.label = label; e.checked = 'clip'; return JSON.stringify(e); } catch (er) { return l; } });
      if (hit) { fs.writeFileSync(f, out.join('\n')); if (this.sums) this.sums.delete(day); }
      return hit;
    } catch (e) { return false; }
  }
  monthCounts(month) {
    const out = {};
    let files = []; try { files = fs.readdirSync(this.dataDir).filter((f) => f.startsWith(month) && f.endsWith('.jsonl')); } catch (e) { /* none */ }
    files.forEach((f) => { const evs = this.readDay(f.slice(0, 10)); out[f.slice(0, 10)] = evs.length; });
    return out;
  }
  pic(id, res) {
    if (!/^[a-z0-9]{6,20}$/.test(id)) throw new Error('Not found');
    const day = Cams.ymdOf(parseInt(id.slice(0, -6), 36)), f = path.join(this.dataDir, 'pics', day, id + '.jpg');
    if (!fs.existsSync(f)) throw new Error('Not found');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' }); fs.createReadStream(f).pipe(res);
  }
  // forget the detections of one camera (or all) — used when its recordings are deleted to start again
  forget(camId) {
    let L = []; try { L = fs.readdirSync(this.dataDir); } catch (e) { return; }
    L.forEach((f) => {
      if (!/^(paths-)?\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) return; const p = path.join(this.dataDir, f);
      if (!camId) return fs.rmSync(p, { force: true });
      try { const keep = fs.readFileSync(p, 'utf8').split('\n').filter((ln) => { if (!ln) return false; try { const o = JSON.parse(ln); return o.cam !== camId && o.id !== camId && o.camera !== camId; } catch (e) { return true; } }); if (keep.length) fs.writeFileSync(p, keep.join('\n') + '\n'); else fs.rmSync(p, { force: true }); } catch (e) { /* */ }
    });
    if (!camId) { try { fs.rmSync(path.join(this.dataDir, 'pics'), { recursive: true, force: true }); } catch (e) { /* */ } }
  }
  prune() {
    const days = Math.max(7, (this.store.config.cams && this.store.config.cams.recording && this.store.config.cams.recording.days) || 30);
    const cutoff = Cams.ymdOf(Date.now() - days * 864e5);
    try { fs.readdirSync(this.dataDir).forEach((f) => { if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) fs.rmSync(path.join(this.dataDir, f), { force: true }); if (/^paths-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(6, 16) < cutoff) fs.rmSync(path.join(this.dataDir, f), { force: true }); if (/^sum-\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(4, 14) < cutoff) fs.rmSync(path.join(this.dataDir, f), { force: true }); }); } catch (e) { /* none */ }
    try { fs.readdirSync(path.join(this.dataDir, 'pics')).forEach((d) => { if (d < cutoff) fs.rmSync(path.join(this.dataDir, 'pics', d), { recursive: true, force: true }); }); } catch (e) { /* none */ }
  }

  // ---------- smart search: plain words -> filters ----------
  parse(q, now) {
    q = String(q || '').toLowerCase();
    now = now || Date.now();
    const has = (re) => re.test(q);
    const groups = new Set(), labels = new Set(), colors = new Set();
    if (has(/\b(person|people|someone|somebody|man|men|woman|women|kid|kids|child|guy|visitor|anyone|human)\b/)) groups.add('person');
    if (has(/\b(vehicle|vehicles|car|cars|truck|trucks|van|suv|bus|motorcycle|bike|bicycle|traffic)\b/)) groups.add('vehicle');
    if (has(/\b(animal|animals|dog|dogs|cat|cats|bird|birds|deer|horse|cow|pet|pets)\b/)) groups.add('animal');
    if (has(/\b(package|packages|parcel|box|delivery|deliveries|bag|suitcase)\b/)) groups.add('package');
    if (has(/\b(doorbell|ding|ring|rang|knock)\b/)) groups.add('doorbell');
    if (has(/\bmotion\b/)) groups.add('motion');
    [['truck', /\btrucks?\b/], ['car', /\bcars?\b/], ['dog', /\bdogs?\b/], ['cat', /\bcats?\b/], ['bird', /\bbirds?\b/], ['bicycle', /\b(bike|bicycle)s?\b/], ['motorcycle', /\bmotorcycles?\b/], ['bus', /\bbus\b/]].forEach(([l, re]) => { if (re.test(q)) labels.add(l); });
    ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'white', 'black', 'gray', 'silver', 'brown'].forEach((c) => { if (new RegExp('\\b' + c + '\\b').test(q)) colors.add(c); });
    if (/\bgrey\b/.test(q)) colors.add('gray');
    if (colors.has('gray')) colors.add('silver'); if (colors.has('silver')) colors.add('gray');
    // cameras by name
    const camIds = this.cams.all().filter((c) => { const n = c.name.toLowerCase(); return q.includes(n) || n.split(/\s+/).filter((w) => w.length > 3 && !/^(camera|cam)$/.test(w)).some((w) => new RegExp('\\b' + w.replace(/[^a-z0-9]/g, '') + '\\b').test(q)); }).map((c) => c.id);
    // time
    const d0 = (n) => { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - n); return d.getTime(); };
    let from = 0, to = now, when = '', hours = null;
    if (has(/\blast night\b/)) { from = d0(1) + 18 * 3600e3; to = d0(0) + 6 * 3600e3; when = 'last night'; }
    else if (has(/\btonight\b/)) { from = d0(0) + 18 * 3600e3; when = 'tonight'; }
    else if (has(/\byesterday\b/)) { from = d0(1); to = d0(0); when = 'yesterday'; }
    else if (has(/\btoday\b/)) { from = d0(0); when = 'today'; }
    else if (has(/\b(this|past) week\b/)) { from = d0(new Date(now).getDay()); when = 'this week'; }
    else if (has(/\blast week\b/)) { const s = d0(new Date(now).getDay() + 7); from = s; to = s + 7 * 864e5; when = 'last week'; }
    else if (has(/\bthis month\b/)) { const d = new Date(now); from = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); when = 'this month'; }
    else if (has(/\blast month\b/)) { const d = new Date(now); from = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(); to = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); when = 'last month'; }
    const nd = /\b(?:last|past) (\d{1,3}) days?\b/.exec(q); if (nd) { from = d0(+nd[1]); to = now; when = `last ${nd[1]} days`; }
    const wd = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(q);
    if (wd) { const want = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(wd[1]); let back = (new Date(now).getDay() - want + 7) % 7; if (back === 0 && !/\btoday\b/.test(q)) back = 7; from = d0(back); to = from + 864e5; when = wd[1]; }
    const md = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(q) || /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(q);
    const mn = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})\b/.exec(q);
    if (md || mn) {
      let y = new Date(now).getFullYear(), m, d;
      if (mn) { m = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(mn[1]); d = +mn[2]; }
      else if (md[0].includes('-')) { y = +md[1]; m = +md[2] - 1; d = +md[3]; }
      else { m = +md[1] - 1; d = +md[2]; if (md[3]) y = +md[3] < 100 ? 2000 + +md[3] : +md[3]; }
      from = new Date(y, m, d).getTime(); if (from > now) from = new Date(y - 1, m, d).getTime(); to = from + 864e5; when = `${m + 1}/${d}`;
    }
    if (has(/\b(morning)\b/)) hours = [5, 12]; else if (has(/\bafternoon\b/)) hours = [12, 17]; else if (has(/\bevening\b/)) hours = [17, 22]; else if (has(/\b(overnight|middle of the night)\b/)) hours = [22, 5];
    const ago = /\b(?:last|past) (\d{1,2}) hours?\b/.exec(q); if (ago) { from = now - +ago[1] * 3600e3; to = now; when = `last ${ago[1]} hours`; }
    return { groups: Array.from(groups), labels: Array.from(labels), colors: Array.from(colors), cams: camIds, from, to, hours, when };
  }
  search(b) {
    const now = Date.now(), p = this.parse(b.q, now);
    if (Array.isArray(b.groups) && b.groups.length) p.groups = b.groups.filter((g) => /^(person|vehicle|animal|package|doorbell|motion)$/.test(g));
    if (Array.isArray(b.cams) && b.cams.length) p.cams = b.cams.map(String);
    if (b.from) p.from = +b.from; if (b.to) p.to = +b.to;
    if (Array.isArray(b.hours) && b.hours.length === 2 && b.hours[0] !== b.hours[1]) p.hours = [+b.hours[0], +b.hours[1]];
    // words the simple search can't read ("police", "FedEx", "red hat"): say so instead of showing everything
    const qWords = String(b.q || '').toLowerCase().replace(/\b(show|find|me|the|a|an|any|all|at|on|in|of|by|from|with|and|or|was|were|is|there|when|what|who|did|camera|cameras)\b/g, ' ').trim();
    if (qWords && !p.groups.length && !p.labels.length && !p.colors.length && !p.cams.length && !p.when && !p.hours) return { understood: '', results: [], needSmart: true };
    const keepDays = Math.max(7, (this.store.config.cams && this.store.config.cams.recording && this.store.config.cams.recording.days) || 30);
    if (!p.from) p.from = now - Math.min(keepDays, 90) * 864e5;
    const out = [];
    for (let t = new Date(Cams.ymdOf(p.to) + 'T00:00:00').getTime(); t >= p.from - 864e5 && out.length < 300; t -= 864e5) {
      this.readDay(Cams.ymdOf(t)).reverse().forEach((e) => {
        if (out.length >= 300 || e.t < p.from || e.t > p.to) return;
        if (p.groups.length && !p.groups.includes(e.group)) return;
        if (p.labels.length && (e.group === 'vehicle' || e.group === 'animal')) {
          const carish = (l) => l === 'car' || l === 'truck';     // the model mixes these up, so treat them alike
          if (!p.labels.includes(e.label) && !(carish(e.label) && p.labels.some(carish))) return;
        }
        if (p.colors.length && !p.colors.includes(e.color)) return;
        if (p.cams.length && !p.cams.includes(e.cam)) return;
        if (p.hours) { const h = new Date(e.t).getHours(); if (p.hours[0] < p.hours[1] ? (h < p.hours[0] || h >= p.hours[1]) : (h < p.hours[0] && h >= p.hours[1])) return; }
        out.push(e);
      });
    }
    // "person getting in a car", "someone near the truck": keep only moments where both kinds were seen together
    let together = '';
    if (p.groups.length >= 2 && /\b(in|into|out|getting|get|got|enter\w*|exit\w*|leav\w*|arriv\w*|near|by|next|beside|with|walking)\b/.test(String(b.q || '').toLowerCase())) {
      const byCam = {}; out.forEach((e) => (byCam[e.cam] = byCam[e.cam] || []).push(e));
      const keep = out.filter((e) => (byCam[e.cam] || []).some((o) => o !== e && o.group !== e.group && Math.abs(o.t - e.t) < 90000));
      out.length = 0; keep.forEach((e) => out.push(e)); together = ' seen together';
    }
    out.sort((a, c) => c.t - a.t);
    // the same thing in the same spot again and again (a parked car): one result, with how many times
    const seen = [], dedup = [];
    out.forEach((e) => {
      const near = (x, y) => x && y && Math.abs(x[0] - y[0]) < 0.06 && Math.abs(x[1] - y[1]) < 0.06 && Math.abs(x[2] - y[2]) < 0.06 && Math.abs(x[3] - y[3]) < 0.06;
      const k = seen.find((o) => o.cam === e.cam && o.group === e.group && o.label === e.label && Math.abs(o.t - e.t) < 6 * 3600e3 && near(o.box, e.box));
      if (k) { k.repeats = (k.repeats || 1) + 1; return; }
      const c = Object.assign({}, e); seen.push(c); dedup.push(c);
    });
    out.length = 0; dedup.forEach((e) => out.push(e));
    const camNames = p.cams.map((id) => (this.cams.all().find((c) => c.id === id) || {}).name).filter(Boolean);
    const understood = [p.colors.join('/'), (p.labels.length ? p.labels : p.groups).join(' or ') || 'anything', camNames.length ? 'at ' + camNames.join(', ') : '', p.when, p.hours ? (p.hours[0] === 5 ? 'in the morning' : p.hours[0] === 12 ? 'in the afternoon' : p.hours[0] === 17 ? 'in the evening' : 'overnight') : ''].filter(Boolean).join(' ');
    return { understood: understood + together, results: out };
  }
  // Summary report for a day or a range: counts per camera and kind, busiest hours. Built from the event log only.
  // Reports are added up from one small summary per day instead of re-reading every event (0.7.113): a finished day's
  // summary is worked out once and saved next to its events; today's is kept in memory and counted up as events arrive.
  addSum(sm, e) {
    const c = sm.cams[e.cam] = sm.cams[e.cam] || { id: e.cam, name: e.camName, total: 0, groups: {}, labels: {}, hours: new Array(24).fill(0), first: e.t, last: e.t };
    c.total++; c.groups[e.group] = (c.groups[e.group] || 0) + 1; c.labels[e.label] = (c.labels[e.label] || 0) + 1;
    c.hours[new Date(e.t).getHours()]++; c.first = Math.min(c.first, e.t); c.last = Math.max(c.last, e.t); if (e.camName) c.name = e.camName;
  }
  daySum(day) {
    this.sums = this.sums || new Map();
    if (this.sums.has(day)) return this.sums.get(day);
    const today = Cams.ymdOf(Date.now()), file = path.join(this.dataDir, 'sum-' + day + '.json');
    if (day < today) { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && j.v === 1) { this.keepSum(day, j); return j; } } catch (e) { /* work it out */ } }
    const sm = { v: 1, cams: {} }; this.readDay(day).forEach((e) => this.addSum(sm, e));
    if (day < today) { try { fs.writeFileSync(file, JSON.stringify(sm)); } catch (e) { /* next time */ } }
    this.keepSum(day, sm); return sm;
  }
  keepSum(day, sm) { this.sums.set(day, sm); if (this.sums.size > 40) this.sums.delete(this.sums.keys().next().value); }
  // after midnight, write yesterday's summary and work out the last month's in the background so the first report is instant
  warmSums() { const d0 = Date.now(); let i = 0; const one = () => { if (i > 30) return; try { this.daySum(Cams.ymdOf(d0 - i * 864e5)); } catch (e) { /* */ } i++; setTimeout(one, 1500); }; one(); }   // a day every 1.5 s: never a long pause
  report(b) {
    const now = Date.now(), days = Math.max(1, Math.min(31, +b.days || 1));
    const dayEnd = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };
    const end = b.day ? new Date(b.day + 'T00:00:00').getTime() + 864e5 : dayEnd(now), start = end - days * 864e5;
    const cams = {}, hours = new Array(24).fill(0), totals = {};
    for (let t = start + 36e5; t < end; t += 864e5) {
      const sm = this.daySum(Cams.ymdOf(t));
      Object.values(sm.cams).forEach((x) => {
        const c = cams[x.id] = cams[x.id] || { id: x.id, name: x.name, total: 0, groups: {}, labels: {}, hours: new Array(24).fill(0), first: x.first, last: x.last };
        c.total += x.total; c.first = Math.min(c.first, x.first); c.last = Math.max(c.last, x.last); c.name = x.name || c.name;
        Object.keys(x.groups).forEach((g) => { c.groups[g] = (c.groups[g] || 0) + x.groups[g]; totals[g] = (totals[g] || 0) + x.groups[g]; });
        Object.keys(x.labels).forEach((l) => { c.labels[l] = (c.labels[l] || 0) + x.labels[l]; });
        x.hours.forEach((v, h) => { c.hours[h] += v; hours[h] += v; });
      });
    }
    const busiest = (arr) => { let best = -1, n = 0; arr.forEach((v, i) => { if (v > n) { n = v; best = i; } }); return best < 0 ? null : { hour: best, count: n }; };
    const list = Object.values(cams).sort((a, c) => c.total - a.total).map((c) => Object.assign(c, { busiest: busiest(c.hours) }));
    return { start, end, days, totals, hours, busiest: busiest(hours), cams: list };
  }
  info() { return Object.assign({}, this.status, { enabled: this.enabled, cameras: this.watch.size, msPerFrame: Math.round(this.inferMs) }); }
}

AIService.colorName = colorName;
module.exports = AIService;
