'use strict';
// Valu Dash smart search — the second AI engine. CLIP (OpenAI, MIT licence; ONNX build by Xenova) turns every
// detection and a frame from each camera every few minutes into a 512-number "meaning" vector, and turns your
// words — or a photo you drop in — into the same kind of vector. The closest matches are what you asked for:
// "UPS truck", "man in a red hat", "dog on the porch", or a picture of your own car. It also names what each
// detection looks like ("blue jeans · red cap", "FedEx truck") so the player and alerts can say it.
// Runs on the hub's CPU, downloaded once on request (about 155 MB). Nothing leaves the house except that download.
const fs = require('fs');
const path = require('path');
const https = require('https');

const HF = 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/';
const FILES = { vision: 'onnx/vision_model_quantized.onnx', text: 'onnx/text_model_quantized.onnx', tok: 'tokenizer.json' };
const MEAN = [0.48145466, 0.4578275, 0.40821073], STD = [0.26862954, 0.26130258, 0.27577711];

// What a detection can look like. Each list is scored on its own; the best answer is kept if it clearly wins.
const VOCAB = {
  person: {
    top: ['a red shirt', 'a blue shirt', 'a black jacket', 'a white shirt', 'a gray hoodie', 'a green jacket', 'a yellow safety vest', 'a brown coat', 'an orange shirt'],
    bottom: ['blue jeans', 'black pants', 'khaki pants', 'shorts', 'a skirt', 'gray sweatpants'],
    head: ['a red hat', 'a baseball cap', 'a winter beanie', 'a hood up', 'no hat'],
    carry: ['carrying a box', 'a backpack', 'a delivery uniform', 'a police uniform', 'a food delivery bag', 'walking a dog', 'nothing in their hands']
  },
  vehicle: {
    kind: ['a UPS delivery truck', 'a FedEx delivery truck', 'an Amazon delivery van', 'a USPS mail truck', 'a DHL van', 'a pickup truck', 'a sedan car', 'an SUV', 'a minivan', 'a school bus', 'a police car', 'an ambulance', 'a fire truck', 'a garbage truck', 'a tow truck', 'a food delivery car', 'a motorcycle', 'a bicycle']
  },
  animal: { kind: ['a dog', 'a cat', 'a deer', 'a fox', 'a raccoon', 'a squirrel', 'a bird', 'a rabbit', 'a bear'] },
  package: { kind: ['a cardboard box', 'an envelope', 'a plastic mail bag', 'a grocery bag'] }
};
const PROMPT = { person: (x) => 'a photo of a person wearing ' + x, vehicle: (x) => 'a photo of ' + x, animal: (x) => 'a photo of ' + x, package: (x) => 'a photo of ' + x + ' on the ground' };
const SHORT = (s) => s.replace(/^(a|an) /, '').replace(/ delivery| car$/g, (m) => (m === ' car' ? '' : '')).replace(/^no hat$|^nothing in their hands$/, '');

// ---------- CLIP's word splitter (byte-level BPE), from the model's tokenizer.json ----------
function bytesToUnicode() {
  const bs = []; for (let i = 33; i <= 126; i++) bs.push(i); for (let i = 161; i <= 172; i++) bs.push(i); for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = bs.slice(); let n = 0;
  for (let b = 0; b < 256; b++) if (!bs.includes(b)) { bs.push(b); cs.push(256 + n); n++; }
  const m = {}; bs.forEach((b, i) => { m[b] = String.fromCharCode(cs[i]); }); return m;
}
class Tokenizer {
  constructor(json) {
    const j = typeof json === 'string' ? JSON.parse(json) : json;
    this.vocab = j.model.vocab;
    this.ranks = new Map((j.model.merges || []).map((m, i) => [Array.isArray(m) ? m.join(' ') : m, i]));
    this.b2u = bytesToUnicode(); this.cache = new Map();
    this.sot = this.vocab['<|startoftext|>']; this.eot = this.vocab['<|endoftext|>'];
  }
  bpe(token) {
    if (this.cache.has(token)) return this.cache.get(token);
    let word = token.split(''); word[word.length - 1] += '</w>';
    for (;;) {
      let best = null, rank = Infinity;
      for (let i = 0; i < word.length - 1; i++) { const r = this.ranks.get(word[i] + ' ' + word[i + 1]); if (r !== undefined && r < rank) { rank = r; best = i; } }
      if (best === null) break;
      const a = word[best], b = word[best + 1], out = [];
      for (let i = 0; i < word.length; i++) { if (i < word.length - 1 && word[i] === a && word[i + 1] === b) { out.push(a + b); i++; } else out.push(word[i]); }
      word = out; if (word.length === 1) break;
    }
    this.cache.set(token, word); return word;
  }
  encode(text, len) {
    len = len || 77;
    const clean = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
    const parts = clean.match(/'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/gu) || [];
    const ids = [this.sot];
    parts.forEach((p) => { const u = Array.from(Buffer.from(p, 'utf8')).map((b) => this.b2u[b]).join(''); this.bpe(u).forEach((t) => { if (this.vocab[t] !== undefined) ids.push(this.vocab[t]); }); });
    ids.length = Math.min(ids.length, len - 1); ids.push(this.eot);
    const mask = ids.map(() => 1);
    while (ids.length < len) { ids.push(this.eot); mask.push(0); }
    return { ids, mask };
  }
}

// ---------- pictures → the 224×224 the model wants ----------
function decodeJpeg(buf) { const jpeg = require('jpeg-js'); return jpeg.decode(buf, { useTArray: true, formatAsRGBA: true }); }
function decodeAny(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return decodeJpeg(buf);
  if (buf[0] === 0x89 && buf[1] === 0x50) { try { const { PNG } = require('pngjs'); const p = PNG.sync.read(buf); return { width: p.width, height: p.height, data: p.data }; } catch (e) { throw new Error('Use a JPG photo (PNG needs an extra part)'); } }
  throw new Error('Use a JPG or PNG photo');
}
// box: [x1,y1,x2,y2] as 0..1 of the picture (optional) — crop with a little margin, centre-square, resize to 224
function toTensor(img, box) {
  let x1 = 0, y1 = 0, x2 = img.width, y2 = img.height;
  if (box) {
    const bw = (box[2] - box[0]) * img.width, bh = (box[3] - box[1]) * img.height, m = 0.12;
    x1 = Math.max(0, box[0] * img.width - bw * m); x2 = Math.min(img.width, box[2] * img.width + bw * m);
    y1 = Math.max(0, box[1] * img.height - bh * m); y2 = Math.min(img.height, box[3] * img.height + bh * m);
  }
  let w = x2 - x1, h = y2 - y1; const side = Math.max(8, Math.min(w, h));
  const cx = x1 + w / 2, cy = y1 + h / 2; x1 = Math.max(0, cx - side / 2); y1 = Math.max(0, cy - side / 2);
  const out = new Float32Array(3 * 224 * 224), d = img.data, W = img.width, H = img.height;
  for (let y = 0; y < 224; y++) {
    for (let x = 0; x < 224; x++) {
      const sx = x1 + (x + 0.5) * side / 224 - 0.5, sy = y1 + (y + 0.5) * side / 224 - 0.5;
      const xa = Math.max(0, Math.min(W - 1, Math.floor(sx))), ya = Math.max(0, Math.min(H - 1, Math.floor(sy)));
      const xb = Math.min(W - 1, xa + 1), yb = Math.min(H - 1, ya + 1), fx = Math.max(0, Math.min(1, sx - xa)), fy = Math.max(0, Math.min(1, sy - ya));
      for (let c = 0; c < 3; c++) {
        const v = (d[(ya * W + xa) * 4 + c] * (1 - fx) + d[(ya * W + xb) * 4 + c] * fx) * (1 - fy) + (d[(yb * W + xa) * 4 + c] * (1 - fx) + d[(yb * W + xb) * 4 + c] * fx) * fy;
        out[c * 224 * 224 + y * 224 + x] = (v / 255 - MEAN[c]) / STD[c];
      }
    }
  }
  return out;
}
function norm(v) { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; s = Math.sqrt(s) || 1; const o = new Float32Array(v.length); for (let i = 0; i < v.length; i++) o[i] = v[i] / s; return o; }
// stored as 512 signed bytes (×127) — 512 bytes per picture, plenty precise for search
function pack(v) { const b = Buffer.alloc(v.length); for (let i = 0; i < v.length; i++) b.writeInt8(Math.max(-127, Math.min(127, Math.round(v[i] * 127 * 2))), i); return b.toString('base64'); }
function unpack(s) { const b = Buffer.from(s, 'base64'), o = new Float32Array(b.length); for (let i = 0; i < b.length; i++) o[i] = b.readInt8(i) / (127 * 2); return o; }
function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }

function download(url, dest, onBytes) {
  return new Promise((ok, bad) => {
    const go = (u, hops) => https.get(u, { headers: { 'User-Agent': 'ValuDash' } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 6) { r.resume(); return go(new URL(r.headers.location, u).toString(), hops + 1); }
      if (r.statusCode !== 200) { r.resume(); return bad(new Error('Download answered ' + r.statusCode)); }
      const total = +r.headers['content-length'] || 0, tmp = dest + '.part', f = fs.createWriteStream(tmp); let got = 0;
      r.on('data', (c) => { got += c.length; onBytes && onBytes(got, total); });
      r.pipe(f); f.on('finish', () => { f.close(() => { fs.renameSync(tmp, dest); ok(); }); }); f.on('error', bad); r.on('error', bad);
    }).on('error', bad);
    go(url, 0);
  });
}

class Clip {
  constructor(opts) {
    this.dir = path.join(opts.dataDir, 'models', 'clip'); fs.mkdirSync(this.dir, { recursive: true });
    this.eventsDir = opts.eventsDir; this.cams = opts.cams;
    this.state = { mode: this.installed() ? 'loading' : 'off', message: '', pct: 0, indexed: 0, backlog: 0 };
    this.q = []; this.running = false; this.vocabVec = null; this.textCache = new Map();
    if (this.installed()) this.load().catch((e) => { this.state = { mode: 'error', message: 'Smart search couldn’t start: ' + e.message, pct: 0 }; });
  }
  installed() { return Object.values(FILES).every((f) => fs.existsSync(path.join(this.dir, path.basename(f)))); }
  info() { return Object.assign({ installed: this.installed(), sizeMB: 155 }, this.state); }
  async install() {
    if (this.state.mode === 'downloading') return this.info();
    this.state = { mode: 'downloading', message: 'Downloading the smart-search model…', pct: 0, indexed: 0, backlog: 0 };
    (async () => {
      try {
        const list = Object.values(FILES), sizes = { vision: 89, text: 65, tok: 2 }; let done = 0;
        for (const k of Object.keys(FILES)) {
          const dest = path.join(this.dir, path.basename(FILES[k]));
          if (!fs.existsSync(dest)) await download(HF + FILES[k], dest, (g, t) => { this.state.pct = Math.round(((done + (t ? g / t : 0) * sizes[k]) / 156) * 100); });
          done += sizes[k];
        }
        void list; await this.load(); this.backfill(30);
      } catch (e) { this.state = { mode: 'error', message: 'Smart search download failed: ' + e.message, pct: 0 }; }
    })();
    return this.info();
  }
  async load() {
    const ort = require('onnxruntime-node'); this.ort = ort;
    const threads = Math.max(1, Math.min(2, require('os').cpus().length - 2));
    this.vision = await ort.InferenceSession.create(path.join(this.dir, path.basename(FILES.vision)), { intraOpNumThreads: threads });
    this.text = await ort.InferenceSession.create(path.join(this.dir, path.basename(FILES.text)), { intraOpNumThreads: threads });
    this.tok = new Tokenizer(fs.readFileSync(path.join(this.dir, 'tokenizer.json'), 'utf8'));
    this.state = Object.assign(this.state, { mode: 'live', message: 'Smart search is on', pct: 100 });
    this.vocabVec = null;
  }
  ready() { return this.state.mode === 'live' && this.vision && this.text; }
  async embedImage(img, box) {
    const t = new this.ort.Tensor('float32', toTensor(img, box), [1, 3, 224, 224]);
    const name = this.vision.inputNames[0], out = await this.vision.run({ [name]: t });
    const o = out.image_embeds || out[this.vision.outputNames.find((n) => /embed/.test(n)) || this.vision.outputNames[0]];
    return norm(o.data);
  }
  async embedText(text) {
    if (this.textCache.has(text)) return this.textCache.get(text);
    const { ids, mask } = this.tok.encode(text), feeds = {};
    this.text.inputNames.forEach((n) => {
      if (/mask/.test(n)) feeds[n] = new this.ort.Tensor('int64', BigInt64Array.from(mask.map(BigInt)), [1, mask.length]);
      else feeds[n] = new this.ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]);
    });
    const out = await this.text.run(feeds), o = out.text_embeds || out[this.text.outputNames.find((n) => /embed/.test(n)) || this.text.outputNames[0]];
    const v = norm(o.data); if (this.textCache.size > 500) this.textCache.clear(); this.textCache.set(text, v); return v;
  }
  async vocab() {
    if (this.vocabVec) return this.vocabVec;
    const out = {};
    for (const g of Object.keys(VOCAB)) { out[g] = {}; for (const k of Object.keys(VOCAB[g])) { out[g][k] = []; for (const x of VOCAB[g][k]) out[g][k].push({ x, v: await this.embedText(PROMPT[g](x)) }); } }
    this.vocabVec = out; return out;
  }
  // Name what a detection looks like: "blue jeans · red hat", "UPS truck"
  async describe(group, v) {
    const V = (await this.vocab())[group]; if (!V) return '';
    const bits = [];
    Object.keys(V).forEach((k) => {
      const sc = V[k].map((e) => ({ x: e.x, s: dot(v, e.v) })).sort((a, b) => b.s - a.s);
      const top = sc[0], next = sc[1] || { s: 0 }, soft = Math.exp((top.s - next.s) * 100);   // CLIP's own 100× scale
      // 0.7.220: unusual answers (police car, ambulance, school bus, a delivery brand, a police uniform) were shown far too
      // easily — "police" on an ordinary car at night. They now need a clear win; ordinary words keep the old bar.
      const rare = /police|ambulance|fire truck|school bus|garbage|UPS|FedEx|Amazon|USPS|DHL|uniform|bear|fox|deer|raccoon/i.test(top.x);
      if (top.s > (rare ? 0.24 : 0.2) && soft > (rare ? 6 : 1.6)) { const w = SHORT(top.x); if (w) bits.push(w); }
    });
    return bits.join(' · ');
  }
  // Is this a delivered package? CLIP compares the picture with words for packages and for things that aren't.
  // img: { width, height, data RGBA }, box: 0..1. Returns 0..1, or null when the model isn't ready.
  // 0.7.203: second opinion on people vs animals. The fast detector (YOLOX-tiny) sometimes calls a small dog a
  // person; CLIP looks at the same box and, when it clearly disagrees, the sighting is corrected.
  async verifyKind(img, box) {
    if (!this.ready() || !box) return null;
    const C = { person: ['a photo of a person', 'a photo of a man', 'a photo of a woman', 'a photo of a child'],
      dog: ['a photo of a dog', 'a photo of a small dog', 'a photo of a puppy'], cat: ['a photo of a cat', 'a photo of a kitten'] };
    const v = await this.embedImage(img, box), keys = [], sc = [];
    for (const k of Object.keys(C)) for (const t of C[k]) { keys.push(k); sc.push(dot(v, await this.embedText(t)) * 100); }
    const mx = Math.max.apply(null, sc), ex = sc.map((x) => Math.exp(x - mx)), sum = ex.reduce((a, b) => a + b, 0), p = {};
    keys.forEach((k, i) => { p[k] = (p[k] || 0) + ex[i] / sum; });
    const best = Object.keys(p).sort((a, b) => p[b] - p[a])[0];
    return { group: best === 'person' ? 'person' : 'animal', label: best, p: p[best] };
  }
  async verifyVehicle(img, box) {
    if (!this.ready() || !box) return null;
    const yes = ['a photo of a car', 'a photo of a truck', 'a photo of a van', 'a photo of an SUV', 'a photo of a motorcycle', 'a photo of a bicycle'];
    const no = ['a photo of an office chair', 'a photo of a computer monitor', 'a photo of a monitor arm', 'a photo of a desk', 'a photo of furniture', 'a photo of a lamp', 'a photo of cables', 'a photo of a room', 'a photo of a box', 'a photo of a shelf'];
    const v = await this.embedImage(img, box), sc = [];
    for (const t of yes.concat(no)) sc.push(dot(v, await this.embedText(t)) * 100);
    const mx = Math.max.apply(null, sc), ex = sc.map((x) => Math.exp(x - mx)), sum = ex.reduce((a, b) => a + b, 0);
    const pv = ex.slice(0, yes.length).reduce((a, b) => a + b, 0) / sum;
    return { vehicle: pv >= 0.5, p: pv >= 0.5 ? pv : 1 - pv };
  }
  async packageScore(img, box) {
    if (!this.ready()) return null;
    const POS = ['a cardboard box on the ground', 'a delivered package on a doorstep', 'a brown shipping box', 'a parcel left at a front door', 'a padded envelope mailer on the ground', 'a plastic delivery bag on a porch', 'an amazon package'];
    const NEG = ['an empty porch', 'a doormat', 'a person', 'a person carrying a bag', 'a flower pot', 'a shadow on the ground', 'a chair', 'a dog', 'a cat', 'a car', 'grass', 'a wall', 'a door', 'a trash can', 'a pair of shoes', 'a step'];
    const v = await this.embedImage(img, box), sc = [];
    for (const t of POS.concat(NEG)) sc.push(dot(v, await this.embedText(t)) * 100);
    const mx = Math.max.apply(null, sc), ex = sc.map((x) => Math.exp(x - mx)), sum = ex.reduce((a, b) => a + b, 0);
    return ex.slice(0, POS.length).reduce((a, b) => a + b, 0) / sum;
  }
  // ---------- indexing ----------
  vecFile(day) { return path.join(this.eventsDir, 'vec-' + day + '.jsonl'); }
  picFile(ev) { const day = this.ymd(ev.t); return path.join(this.eventsDir, 'pics', day, ev.id + '.jpg'); }
  ymd(t) { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  add(ev) { if (!ev || !ev.pic) return; this.q.push(ev); if (this.q.length > 2000) this.q.shift(); this.state.backlog = this.q.length; this.pump(); }
  async pump() {
    if (this.running || !this.ready()) return; this.running = true;
    try {
      while (this.q.length) {
        const ev = this.q.shift(); this.state.backlog = this.q.length;
        try {
          const img = decodeJpeg(fs.readFileSync(this.picFile(ev)));
          const rec = { id: ev.id, t: ev.t, cam: ev.cam, cn: ev.camName || '', g: ev.group || '' };
          if (ev.box && ev.group === 'vehicle' && this.onRelabel) {   // 0.7.210: is it really a vehicle?
            const k = await this.verifyVehicle(img, ev.box);
            if (k && !k.vehicle && k.p >= 0.65) { ev.group = 'motion'; ev.label = 'motion'; rec.g = 'motion'; this.onRelabel(ev, { group: 'motion', label: 'motion', p: k.p, was: 'vehicle' }); }
          }
          if (ev.box && /^(person|animal)$/.test(ev.group) && this.onRelabel) {
            const k = await this.verifyKind(img, ev.box);
            if (k && k.group !== ev.group && k.p >= 0.65) { ev.group = k.group; ev.label = k.label; rec.g = k.group; this.onRelabel(ev, k); }
          }
          if (ev.box && /^(person|vehicle|animal|package)$/.test(ev.group)) { const v = await this.embedImage(img, ev.box); rec.v = pack(v); rec.d = await this.describe(ev.group, v); }
          rec.f = pack(await this.embedImage(img, null));      // the whole scene too, for things there's no detector for
          fs.appendFileSync(this.vecFile(this.ymd(ev.t)), JSON.stringify(rec) + '\n');
          this.state.indexed++;
          if (rec.d && this.onDescribe) this.onDescribe(ev, rec.d);
        } catch (e) { /* picture gone */ }
        await new Promise((r) => setTimeout(r, 60));            // leave CPU for live video and detection
      }
    } finally { this.running = false; }
  }
  readVec(day) { try { return fs.readFileSync(this.vecFile(day), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; } }
  descriptions(day) { const m = {}; this.readVec(day).forEach((r) => { if (r.d) m[r.id] = r.d; }); return m; }
  backfill(days) {
    const have = new Set();
    for (let i = 0; i < days; i++) {
      const day = this.ymd(Date.now() - i * 864e5); this.readVec(day).forEach((r) => have.add(r.id));
      let evs = []; try { evs = fs.readFileSync(path.join(this.eventsDir, day + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { /* none */ }
      evs.filter((e) => e.pic && !have.has(e.id)).forEach((e) => this.q.push(e));
    }
    this.state.backlog = this.q.length; this.pump();
  }
  // ---------- search: words or a picture, in a time range, on some or all cameras ----------
  async search(b) {
    if (!this.ready()) throw new Error(this.state.mode === 'downloading' ? 'Smart search is still downloading (' + this.state.pct + '%)' : 'Turn on smart search first (Cameras → Search)');
    let qv;
    if (b.image) {
      const m = /^data:image\/(png|jpe?g);base64,(.+)$/.exec(String(b.image)); if (!m) throw new Error('Use a JPG or PNG photo');
      qv = await this.embedImage(decodeAny(Buffer.from(m[2], 'base64')), null);
    } else {
      const q = String(b.q || '').trim(); if (!q) throw new Error('Type what to look for, or add a photo');
      qv = await this.embedText(/^(a|an|the) /i.test(q) || q.split(' ').length > 2 ? 'a photo of ' + q : 'a photo of a ' + q);
    }
    const now = Date.now(), from = +b.from || now - 30 * 864e5, to = +b.to || now, cams = Array.isArray(b.cams) && b.cams.length ? new Set(b.cams.map(String)) : null;
    const hrs = Array.isArray(b.hours) && b.hours.length === 2 && b.hours[0] !== b.hours[1] ? [+b.hours[0], +b.hours[1]] : null;
    const hits = [];
    for (let t = to; t >= from - 864e5; t -= 864e5) {
      this.readVec(this.ymd(t)).forEach((r) => {
        if (r.t < from || r.t > to || (cams && !cams.has(r.cam))) return;
        if (hrs) { const hh = new Date(r.t).getHours() + new Date(r.t).getMinutes() / 60; if (hrs[0] <= hrs[1] ? (hh < hrs[0] || hh >= hrs[1]) : (hh < hrs[0] && hh >= hrs[1])) return; }   // only these hours of each day
        const so = r.v ? dot(qv, unpack(r.v)) : -1, sf = r.f ? dot(qv, unpack(r.f)) * (b.image ? 1 : 0.97) : -1;
        hits.push({ id: r.id, t: r.t, cam: r.cam, cn: r.cn, group: r.g, desc: r.d || '', score: Math.max(so, sf), whole: sf > so });
      });
    }
    hits.sort((a, c) => c.score - a.score);
    // keep clearly-better matches: within reach of the best one, and never more than 80
    const best = hits.length ? hits[0].score : 0, cut = b.image ? best - 0.12 : best - 0.06;
    const out = [], seen = new Set();
    hits.forEach((h) => { if (out.length >= 80 || h.score < cut) return; const k = h.cam + Math.round(h.t / 30000); if (seen.has(k)) return; seen.add(k); out.push(h); });
    const names = {}; this.cams.all().forEach((c) => { names[c.id] = c.name; });
    out.forEach((h) => { h.camName = names[h.cam] || h.cn || h.cam; delete h.cn; h.score = Math.round(h.score * 1000) / 1000; h.pic = true; });
    return { results: out, searched: hits.length };
  }
}
Clip.Tokenizer = Tokenizer;
Clip.toTensor = toTensor;
module.exports = Clip;
