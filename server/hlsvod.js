'use strict';
// Native HLS playback of recordings (0.7.248). A recorded piece (MPEG-TS, H.265 or H.264, as the camera sent it) is
// repackaged — never re-encoded — into fragmented-MP4 HLS: one init.mp4 plus .m4s segments cut at the camera's own
// keyframes, with the HEVC track tagged hvc1 so Safari / iPhone / iPad hand it to the hardware decoder.
// The original file is only read. The packaged copy lives in data/hlsvod/<key>/ and is deleted after it has not been
// used for a while (never while ffmpeg is still writing it or a player asked for it in the last few minutes).
// A piece that is still being recorded is followed as it grows (an EVENT playlist that ends when the piece closes).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');

const KEEP_MS = 3 * 3600e3, BUSY_MS = 10 * 60e3, MAX_BYTES = 20e9, STALL_MS = 20e3;
// smallest H.265 Main-tier level (×30, as in hvc1 codec strings) whose limits hold this picture size and rate
function hevcLevel(w, h, fps) {
  const ps = w * h, sr = ps * fps;
  const L = [[90, 552960, 16588800], [93, 983040, 33177600], [120, 2228224, 66846720], [123, 2228224, 133693440], [150, 8912896, 267386880], [153, 8912896, 534773760], [156, 8912896, 1069547520], [180, 35651584, 1069547520], [183, 35651584, 2139095040], [186, 35651584, 4278190080]];
  const hit = L.find((x) => ps <= x[1] && sr <= x[2]); return hit ? hit[0] : 186;
}
// RFC 6381 codec names from an fMP4 init segment (avcC / hvcC boxes), for the master playlist
function codecsOf(initFile) {
  let b; try { b = fs.readFileSync(initFile); } catch (e) { return ''; }
  const hx = (n) => (n < 16 ? '0' : '') + n.toString(16);
  let v = '', p = b.indexOf('avcC', 0, 'latin1');
  if (p > 0 && p + 8 <= b.length) v = 'avc1.' + hx(b[p + 5]) + hx(b[p + 6]) + hx(b[p + 7]);
  else if ((p = b.indexOf('hvcC', 0, 'latin1')) > 0 && p + 17 <= b.length) {
    const q = p + 4, space = b[q + 1] >> 6, tier = (b[q + 1] >> 5) & 1, prof = b[q + 1] & 31;
    let compat = b.readUInt32BE(q + 2), rev = 0; for (let k = 0; k < 32; k++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; } rev >>>= 0;
    const cons = []; for (let k = 0; k < 6; k++) cons.push(b[q + 6 + k]); while (cons.length && !cons[cons.length - 1]) cons.pop();
    v = 'hvc1.' + ['', 'A', 'B', 'C'][space] + prof + '.' + rev.toString(16).toUpperCase() + '.' + (tier ? 'H' : 'L') + b[q + 12] + cons.map((c) => '.' + c.toString(16).toUpperCase()).join('');
  }
  if (!v) return '';
  return v + (b.indexOf('mp4a', 0, 'latin1') > 0 ? ',mp4a.40.2' : '');
}
const NAME_OK = /^(master\.m3u8|media\.m3u8|init\.mp4|s\d{5}\.m4s)$/;

class HlsVod {
  constructor(o) {   // { dir, ffmpeg, vcodec(file) → { codec, w, h, audio, pix } }
    Object.assign(this, o);
    this.root = path.join(this.dir, 'hlsvod'); fs.mkdirSync(this.root, { recursive: true });
    this.started = Date.now(); this.jobs = new Map();   // key → { proc, done, error, live, file, at, ready: Promise }
    setInterval(() => this.sweep(), 10 * 60e3).unref();
    setTimeout(() => this.sweep(true), 60e3).unref();
  }
  keyOf(f, live) { let st = { size: 0, mtimeMs: 0 }; try { st = fs.statSync(f); } catch (e) { /* */ } return crypto.createHash('sha1').update(f + '|v1|' + (live ? 'live' : st.size + ':' + Math.floor(st.mtimeMs))).digest('hex').slice(0, 24); }

  // Packages a piece (or returns the one already packaged / being packaged). Resolves when a player can start.
  async open(f, live, noAudio) {
    this.recent = this.recent || new Map();   // 0.7.254: Safari asks for the same piece twice within a second — a growing piece is packaged once, not twice
    const rc = !live && !noAudio && this.recent.get(f); if (rc && Date.now() - rc.at < 8000 && fs.existsSync(path.join(this.root, rc.key, 'media.m3u8'))) { const j0 = this.jobs.get(rc.key); if (j0) await j0.ready; return { key: rc.key, live: false, info: this.readInfo(path.join(this.root, rc.key)) }; }
    const key = this.keyOf(f, live), out = path.join(this.root, key);
    if (!live) { this.recent.set(f, { key, at: Date.now() }); if (this.recent.size > 200) this.recent.clear(); }
    const old = this.jobs.get(key);
    if (old) { old.at = Date.now(); await old.ready; return { key, live: old.live, info: old.info }; }
    if (!live && fs.existsSync(path.join(out, 'media.m3u8')) && /#EXT-X-ENDLIST/.test(fs.readFileSync(path.join(out, 'media.m3u8'), 'utf8'))) {
      this.touch(out); const info = this.readInfo(out); return { key, live: false, info };
    }
    fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
    const vc = await this.vcodec(f);
    const hevc = /hevc|h265/.test(vc.codec || ''), h264 = vc.codec === 'h264';
    if (!hevc && !h264) throw new Error('This recording is ' + (vc.codec || 'an unknown format') + ' — use the compatible copy');
    const acopy = !vc.audio || /^(aac)$/.test(vc.audio);   // AAC goes in as it is; G.711 / PCM / Opus become AAC (sound only)
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', '+genpts+discardcorrupt', '-probesize', '20000000', '-analyzeduration', '10000000']
      .concat(live ? ['-follow', '1', '-rw_timeout', String(STALL_MS * 1000)] : [], ['-i', 'file:' + f, '-map', '0:v:0'].concat(noAudio ? ['-an'] : ['-map', '0:a:0?'], ['-c:v', 'copy', '-tag:v', hevc ? 'hvc1' : 'avc1'],
        noAudio ? [] : acopy ? ['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'] : ['-c:a', 'aac', '-b:a', '64k'],
        ['-f', 'hls', '-hls_time', '4', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
          '-hls_segment_filename', path.join(out, 's%05d.m4s'), '-hls_playlist_type', live ? 'event' : 'vod', '-hls_list_size', '0',
          '-hls_flags', 'independent_segments+temp_file', '-master_pl_name', 'master.m3u8', path.join(out, 'media.m3u8')]));
    const info = { codec: hevc ? 'hevc' : 'h264', w: vc.w || 0, h: vc.h || 0, fps: vc.fps || 0, audio: noAudio ? '' : vc.audio || '', audioCopied: acopy && !noAudio, live: !!live, file: f, made: Date.now() };
    fs.writeFileSync(path.join(out, 'info.json'), JSON.stringify(info));
    const proc = spawn(this.ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const job = { proc, live: !!live, file: f, at: Date.now(), err: '', done: false, info };
    proc.stderr.on('data', (d) => { if (job.err.length < 4000) job.err += d; });
    this.jobs.set(key, job);
    job.ready = new Promise((ok, bad) => {
      let tries = 0, over = false;
      const check = () => {
        if (over) return; clearTimeout(job.timer);
        if (job.done && job.code) return (over = true), bad(new Error('Could not package that recording: ' + (job.err.trim().split('\n').pop() || 'ffmpeg ' + job.code)));
        const pl = path.join(out, 'media.m3u8');
        let txt = ''; try { txt = fs.readFileSync(pl, 'utf8'); } catch (e) { /* not yet */ }
        // a finished piece is served when complete (seconds on a local drive); a growing one as soon as it has two segments
        if (live ? (txt.match(/\.m4s/g) || []).length >= 2 : /#EXT-X-ENDLIST/.test(txt)) return (over = true), ok();
        if (++tries > (live ? 300 : 1000)) return (over = true), bad(new Error('The recording took too long to prepare'));
        job.timer = setTimeout(check, live ? 100 : 60);
      };
      job.recheck = check; check();
    });
    proc.on('close', (code) => { job.done = true; job.code = code; if (job.recheck) job.recheck(); if (code) console.log('[hls]', path.basename(f), 'ffmpeg ended with', code + ':', job.err.trim().split('\n').slice(-2).join(' | ')); if (!job.live || !code) this.jobs.delete(key); });
    if (live) {   // normally -rw_timeout ends ffmpeg cleanly (with #EXT-X-ENDLIST) once the recorder closes the piece; this is only a safety net
      let last = -1, still = Date.now();
      job.watch = setInterval(() => {
        let size = 0; try { size = fs.statSync(f).size; } catch (e) { /* moved when filed */ }
        if (size !== last) { last = size; still = Date.now(); return; }
        if (Date.now() - still > STALL_MS * 3 && !job.done) { clearInterval(job.watch); console.log('[hls]', path.basename(f), 'did not finish by itself — stopping it'); try { job.proc.kill('SIGINT'); setTimeout(() => { try { if (!job.done) job.proc.kill('SIGINT'); } catch (e) { /* */ } }, 300); } catch (e) { /* */ } }
      }, 5000);
      proc.on('close', () => clearInterval(job.watch));
    }
    try { await job.ready; } catch (e) {
      // 0.7.250: a piece cut short (e.g. by a restart) can have a sound track without settings — play its picture instead
      if (!noAudio && /0:1|codec parameters|audio|aac/i.test(job.err)) { this.jobs.delete(key); console.log('[hls]', path.basename(f), '— packaging again without sound'); return this.open(f, live, true); }
      throw e;
    }
    return { key, live: !!live, info };
  }
  readInfo(out) { try { return JSON.parse(fs.readFileSync(path.join(out, 'info.json'), 'utf8')); } catch (e) { return {}; } }
  touch(out) { try { const t = new Date(); fs.utimesSync(out, t, t); } catch (e) { /* */ } }

  // Serves one file of a packaged piece. Playlists are never cached (a growing one changes); segments allow byte ranges.
  serve(key, name, res, range) {
    if (!/^[a-f0-9]{24}$/.test(key) || !NAME_OK.test(name)) { console.log('[vod] refused', String(key).slice(0, 6), String(name).slice(0, 40)); res.writeHead(404); return res.end(); }
    const dir = path.join(this.root, key), f = path.join(dir, name);
    const job = this.jobs.get(key); if (job) job.at = Date.now(); this.touch(dir);
    this.seen = this.seen || new Map(); const n0 = (this.seen.get(key) || 0) + 1; this.seen.set(key, n0); if (this.seen.size > 300) this.seen.clear();
    if (n0 <= 14) { const t0 = Date.now(); res.on('finish', () => console.log('[vod]', key.slice(0, 6), name, res.statusCode, range || '-', (Date.now() - t0) + ' ms')); }   // 0.7.251: the first requests of each piece, to see where a slow start comes from
    let st; try { st = fs.statSync(f); } catch (e) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); }
    if (/\.m3u8$/.test(name)) {
      let txt = fs.readFileSync(f, 'utf8');
      if (name === 'master.m3u8') {   // ffmpeg's BANDWIDTH is far too low (it counts the first segment badly) — write it from the real segment sizes
        const i = this.readInfo(dir);
        // 0.7.252: CODECS read from the init segment itself — ffmpeg 5.1 leaves it out of its master playlist for H.264
        // (and for pieces still being recorded), and Safari then never asks for the video.
        let codecs = codecsOf(path.join(dir, 'init.mp4')) || (txt.match(/CODECS="([^"]+)"/) || [])[1];
        // 0.7.249: some cameras label H.265 as level 5.0 even when the picture is far bigger (Reolink dual-lens: 7680×2160),
        // and Safari refuses a stream whose level can't hold its picture. Name the level the picture really needs.
        if (codecs && i.w && i.h) codecs = codecs.replace(/(hvc1\.[^.,]+\.[^.,]+\.L)(\d+)/, (m0, a, lv) => a + Math.max(+lv, hevcLevel(i.w, i.h, i.fps || 30)));
        let peak = 0, sum = 0, n = 0; try { fs.readdirSync(dir).filter((x) => /\.m4s$/.test(x)).forEach((x) => { const b = fs.statSync(path.join(dir, x)).size; peak = Math.max(peak, b); sum += b; n++; }); } catch (e) { /* */ }
        const bw = Math.max(200000, Math.round(peak * 8 / 4 * 1.1)), avg = Math.max(150000, Math.round((n ? sum / n : peak) * 8 / 4));
        txt = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=' + bw + ',AVERAGE-BANDWIDTH=' + avg + (codecs ? ',CODECS="' + codecs + '"' : '') + (i.w ? ',RESOLUTION=' + i.w + 'x' + i.h : '') + (i.fps ? ',FRAME-RATE=' + i.fps.toFixed(3) : '') + ',VIDEO-RANGE=SDR\nmedia.m3u8\n';
      }
      if (name === 'media.m3u8' && !/#EXT-X-START/.test(txt)) txt = txt.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0\n');   // a growing piece starts from its beginning, not its live edge
      const buf = Buffer.from(txt), rm = /bytes=(\d+)-(\d*)/.exec(range || '');
      if (rm && +rm[1] < buf.length) {   // Safari probes with byte ranges — answer them properly
        const a0 = +rm[1], b0 = rm[2] === '' ? buf.length - 1 : Math.min(buf.length - 1, +rm[2]);
        res.writeHead(206, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + a0 + '-' + b0 + '/' + buf.length, 'Content-Length': b0 - a0 + 1 });
        return res.end(buf.subarray(a0, b0 + 1));
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Length': buf.length });
      return res.end(buf);
    }
    const size = st.size, m = /bytes=(\d*)-(\d*)/.exec(range || '');
    let a = 0, b = size - 1;
    if (m) { if (m[1] === '') a = Math.max(0, size - +m[2]); else { a = +m[1]; if (m[2] !== '') b = Math.min(size - 1, +m[2]); } }
    if (a > b || a >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    res.writeHead(m ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp4', 'Content-Length': b - a + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' }, m ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size } : {}));
    fs.createReadStream(f, { start: a, end: b }).pipe(res);
  }

  // Deletes packaged copies nobody has used for KEEP_MS (oldest first if over MAX_BYTES) — never one being written or
  // asked for in the last BUSY_MS. Everything left from before a restart goes at the first sweep (nothing can be using it).
  sweep(startup) {
    let L = [];
    try { L = fs.readdirSync(this.root).filter((n) => /^[a-f0-9]{24}$/.test(n)).map((n) => { const p = path.join(this.root, n); let t = 0, size = 0; try { t = fs.statSync(p).mtimeMs; fs.readdirSync(p).forEach((x) => { try { size += fs.statSync(path.join(p, x)).size; } catch (e) { /* */ } }); } catch (e) { /* */ } return { n, p, t, size }; }); } catch (e) { return; }
    const busy = (x) => { const j = this.jobs.get(x.n); return (j && (!j.done || Date.now() - j.at < BUSY_MS)) || Date.now() - x.t < BUSY_MS; };
    let total = L.reduce((a, x) => a + x.size, 0);
    L.sort((a, b) => a.t - b.t).forEach((x) => {
      if (busy(x) && !startup) return;
      if (startup && (this.jobs.has(x.n) || x.t >= this.started - 1000)) return;   // made since this start: may be playing
      if (startup || Date.now() - x.t > KEEP_MS || total > MAX_BYTES) { try { fs.rmSync(x.p, { recursive: true, force: true }); total -= x.size; } catch (e) { /* */ } }
    });
  }
}
module.exports = { HlsVod };
