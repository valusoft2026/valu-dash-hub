'use strict';
// Recording index and thumbnail track (0.7.176).
//
// The recordings on disk are the source of truth. This file keeps two things beside them:
//   1. A SQLite index of every recorded file (camera, start, end, size, path) so nothing has to walk the recording
//      folders to answer "what is on disk" or "which file holds 11:32". It can always be rebuilt from the folders.
//   2. A thumbnail pack per recorded file: one small picture per complete picture (key frame) in the file, stored
//      as ONE file next to the camera's footage (<Camera>/.thumbs/<same path>.tp). Scrubbing reads a slice of it.
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
let DatabaseSync = null; try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { /* older Node: no index */ }

const MAGIC = Buffer.from('VDTP');

class RecIndex {
  constructor(file, opts) {
    this.file = file; this.ffmpeg = (opts && opts.ffmpeg) || 'ffmpeg'; this.ok = false; this.q = []; this.busy = 0; this.heads = new Map();
    this.onThumbs = (opts && opts.onThumbs) || (() => {});
    if (!DatabaseSync) return;
    try { this.open(); } catch (e) {
      // a damaged index is only a cache: start a new one (the footage is untouched)
      try { fs.renameSync(file, file + '.bad-' + Date.now()); } catch (e2) { /* */ }
      try { this.open(); } catch (e3) { console.log('[index] not available:', e3.message); }
    }
  }
  open() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = this.db = new DatabaseSync(this.file);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;' +
      'CREATE TABLE IF NOT EXISTS pieces(cam TEXT NOT NULL, rel TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, size INTEGER NOT NULL, thumbs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(cam, rel));' +
      'CREATE INDEX IF NOT EXISTS pieces_t ON pieces(cam, start);' +
      'CREATE TABLE IF NOT EXISTS protect(id INTEGER PRIMARY KEY AUTOINCREMENT, cam TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, note TEXT, at INTEGER);' +
      'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);');
    this.s = {
      up: db.prepare('INSERT INTO pieces(cam, rel, start, end, size) VALUES(?,?,?,?,?) ON CONFLICT(cam, rel) DO UPDATE SET start=excluded.start, end=excluded.end, size=excluded.size'),
      get: db.prepare('SELECT * FROM pieces WHERE cam=? AND rel=?'),
      del: db.prepare('DELETE FROM pieces WHERE cam=? AND rel=?'),
      delCam: db.prepare('DELETE FROM pieces WHERE cam=?'),
      all: db.prepare('SELECT cam, rel, start, end, size FROM pieces ORDER BY start'),
      at: db.prepare('SELECT * FROM pieces WHERE cam=? AND start<=? AND end>? ORDER BY start DESC LIMIT 1'),
      range: db.prepare('SELECT * FROM pieces WHERE cam=? AND end>? AND start<? ORDER BY start'),
      thumbs: db.prepare('UPDATE pieces SET thumbs=? WHERE cam=? AND rel=?'),
      need: db.prepare("SELECT cam, rel, start, end FROM pieces WHERE thumbs=0 AND (rel LIKE '%.ts' OR rel LIKE '%.mp4') AND end-start>=30000 AND end<? ORDER BY start DESC LIMIT ?"),
      count: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes, COALESCE(SUM(thumbs>0),0) AS withThumbs, MIN(start) AS oldest FROM pieces'),
      mget: db.prepare('SELECT v FROM meta WHERE k=?'), mset: db.prepare('INSERT INTO meta(k, v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v'),
      pAdd: db.prepare('INSERT INTO protect(cam, start, end, note, at) VALUES(?,?,?,?,?)'), pDel: db.prepare('DELETE FROM protect WHERE id=?'),
      pAll: db.prepare('SELECT * FROM protect ORDER BY start DESC'), pDelCam: db.prepare('DELETE FROM protect WHERE cam=?')
    };
    this.ok = true; this.prot = null;
  }
  meta(k, v) { if (!this.ok) return null; if (v === undefined) { const r = this.s.mget.get(k); return r ? r.v : null; } this.s.mset.run(k, String(v)); return v; }

  // ---- files ----
  upsert(cam, rel, start, end, size) { if (!this.ok) return; try { this.s.up.run(cam, rel, Math.round(start), Math.round(Math.max(end, start + 1000)), Math.round(size || 0)); } catch (e) { /* the index is a cache */ } }
  get(cam, rel) { if (!this.ok) return null; try { return this.s.get.get(cam, rel) || null; } catch (e) { return null; } }
  remove(cam, rel) { if (!this.ok) return; try { this.s.del.run(cam, rel); } catch (e) { /* */ } this.heads.delete(cam + '|' + rel); }
  removeCam(cam) { if (!this.ok) return; try { this.s.delCam.run(cam); } catch (e) { /* */ } }
  removePath(root, full) { const r = this.split(root, full); if (r) this.remove(r.cam, r.rel); return r; }
  split(root, full) { const rel = path.relative(root, full); if (!rel || rel.startsWith('..')) return null; const i = rel.indexOf(path.sep); return i < 0 ? null : { cam: rel.slice(0, i), rel: rel.slice(i + 1) }; }
  files() { return this.ok ? this.s.all.all() : []; }
  at(cam, t) { if (!this.ok) return null; try { return this.s.at.get(cam, Math.round(t), Math.round(t)) || null; } catch (e) { return null; } }
  range(cam, t0, t1) { if (!this.ok) return []; try { return this.s.range.all(cam, Math.round(t0), Math.round(t1)); } catch (e) { return []; } }
  info() { if (!this.ok) return { ok: false }; const c = this.s.count.get(); return { ok: true, ready: this.meta('ready') === '1', files: c.n, bytes: c.bytes, withThumbs: c.withThumbs, oldest: c.oldest || 0, queue: this.q.length, protected: this.protects().length }; }
  // Replace the whole index with what a walk of the recording folders found (rebuild / periodic check).
  replaceAll(root, list) {
    if (!this.ok) return;
    const had = new Map(); this.s.all.all().forEach((r) => had.set(r.cam + '|' + r.rel, r));
    const db = this.db; db.exec('BEGIN');
    try {
      list.forEach((f) => { const k = f.cam + '|' + f.rel, old = had.get(k); had.delete(k); if (!old || old.size !== f.size) this.s.up.run(f.cam, f.rel, Math.round(f.start), Math.round(Math.max(f.end, f.start + 1000)), Math.round(f.size)); });
      had.forEach((r) => this.s.del.run(r.cam, r.rel));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) { /* */ } throw e; }
    this.meta('root', root); this.meta('ready', '1'); this.meta('checked', Date.now());
  }
  backup(dest) { if (!this.ok) return false; try { fs.rmSync(dest, { force: true }); this.db.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'"); return true; } catch (e) { return false; } }

  // ---- protected footage (never deleted automatically) ----
  protects() { if (!this.ok) return []; if (!this.prot) { try { this.prot = this.s.pAll.all(); } catch (e) { this.prot = []; } } return this.prot; }
  protect(cam, start, end, note) { if (!this.ok) throw new Error('The recording index is not available'); start = Math.round(+start); end = Math.round(+end); if (!cam || !start || !(end > start)) throw new Error('Pick a start and an end'); this.s.pAdd.run(cam, start, end, String(note || '').slice(0, 120), Date.now()); this.prot = null; return this.protects(); }
  unprotect(id) { if (!this.ok) return []; this.s.pDel.run(Math.round(+id)); this.prot = null; return this.protects(); }
  isProtected(cam, start, end) { const P = this.protects(); for (let i = 0; i < P.length; i++) if (P[i].cam === cam && P[i].start < end && P[i].end > start) return true; return false; }

  // ---- thumbnail packs ----
  packPath(root, cam, rel) { return path.join(root, cam, '.thumbs', rel + '.tp'); }
  // One small picture per complete picture in the file, without decoding anything in between. Runs one or two at a time.
  queueThumbs(root, cam, rel, start, end, first) {
    if (!this.ok || !/\.(ts|mp4)$/i.test(rel)) return;
    if (this.q.some((x) => x.cam === cam && x.rel === rel)) return;
    const job = { root, cam, rel, start, end }; if (first) this.q.unshift(job); else this.q.push(job);
    this.pump();
  }
  pump() {
    while (this.busy < 2 && this.q.length) {
      const j = this.q.shift(); this.busy++;
      this.makePack(j).then((n) => { try { this.s.thumbs.run(n > 0 ? n : -1, j.cam, j.rel); } catch (e) { /* */ } if (n > 0) this.onThumbs(j, n); })
        .catch(() => { try { this.s.thumbs.run(-1, j.cam, j.rel); } catch (e) { /* */ } })
        .finally(() => { this.busy--; setImmediate(() => this.pump()); });
    }
  }
  backfill(root, limit) { if (!this.ok || this.q.length > 4) return 0; let rows = []; try { rows = this.s.need.all(Date.now() - 20e3, limit || 6); } catch (e) { return 0; } rows.forEach((r) => this.queueThumbs(root, r.cam, r.rel, r.start, r.end)); return rows.length; }
  makePack(j) {
    return new Promise((ok, bad) => {
      const src = path.join(j.root, j.cam, j.rel), dest = this.packPath(j.root, j.cam, j.rel);
      if (!fs.existsSync(src)) return bad(new Error('gone'));
      const chunks = []; let bytes = 0;
      const p = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-skip_frame', 'nokey', '-i', src, '-an', '-vf', 'scale=384:-2', '-vsync', '0', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 90e3);
      p.stdout.on('data', (d) => { bytes += d.length; if (bytes < 64e6) chunks.push(d); });
      p.on('error', (e) => { clearTimeout(to); bad(e); });
      p.on('exit', () => {
        clearTimeout(to);
        try {
          const all = Buffer.concat(chunks), offs = [], lens = []; let a = all.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
          const END = Buffer.from([0xff, 0xd9, 0xff, 0xd8]);
          while (a >= 0 && a < all.length) { let b = all.indexOf(END, a + 3); const stop = b < 0 ? all.length : b + 2; offs.push(a); lens.push(stop - a); a = b < 0 ? -1 : b + 2; }
          if (!offs.length) return bad(new Error('no pictures'));
          const base = offs[0], head = Buffer.from(JSON.stringify({ v: 1, start: j.start, end: j.end, n: offs.length, offs: offs.map((x) => x - base), lens }));
          const len = Buffer.alloc(4); len.writeUInt32LE(head.length, 0);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest + '.part', Buffer.concat([MAGIC, len, head, all.subarray(base)])); fs.renameSync(dest + '.part', dest);
          this.heads.delete(j.cam + '|' + j.rel); ok(offs.length);
        } catch (e) { bad(e); }
      });
    });
  }
  head(root, cam, rel) {
    const k = cam + '|' + rel; if (this.heads.has(k)) return this.heads.get(k);
    let fd = null, h = null;
    try {
      fd = fs.openSync(this.packPath(root, cam, rel), 'r'); const b = Buffer.alloc(8); fs.readSync(fd, b, 0, 8, 0);
      if (b.subarray(0, 4).equals(MAGIC)) { const n = b.readUInt32LE(4), hb = Buffer.alloc(n); fs.readSync(fd, hb, 0, n, 8); h = JSON.parse(hb.toString()); h.data = 8 + n; }
    } catch (e) { h = null; } finally { if (fd != null) try { fs.closeSync(fd); } catch (e) { /* */ } }
    if (this.heads.size > 400) this.heads.clear();
    this.heads.set(k, h); return h;
  }
  // The picture nearest to time t, straight from the pack (no video is opened). null when there is none.
  thumbAt(root, cam, t) {
    const p = this.at(cam, t); if (!p || !(p.thumbs > 0)) return null;
    const h = this.head(root, cam, p.rel); if (!h || !h.n) return null;
    const span = Math.max(1, (h.end || p.end) - (h.start || p.start)), i = Math.max(0, Math.min(h.n - 1, Math.floor((t - (h.start || p.start)) / span * h.n)));
    let fd = null;
    try { fd = fs.openSync(this.packPath(root, cam, p.rel), 'r'); const b = Buffer.alloc(h.lens[i]); fs.readSync(fd, b, 0, b.length, h.data + h.offs[i]); return b; }
    catch (e) { return null; } finally { if (fd != null) try { fs.closeSync(fd); } catch (e) { /* */ } }
  }
  removePack(root, cam, rel) { try { fs.rmSync(this.packPath(root, cam, rel), { force: true }); } catch (e) { /* */ } this.heads.delete(cam + '|' + rel); }
}

module.exports = RecIndex;
