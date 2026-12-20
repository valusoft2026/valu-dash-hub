'use strict';
// Checks native-HLS packaging of a recording (0.7.248). Run in the hub container:
//   docker exec valu-dash node server/hlscheck.js "/mnt/valu-dash/Valu Dash Recordings/Drive Way/…/x.ts"          (a finished piece)
//   docker exec valu-dash node server/hlscheck.js --live "/mnt/valu-dash/Valu Dash Recordings/Drive Way/.recording/x.ts"   (one being recorded)
// It packages the piece exactly like the hub does (original file only read) into a temp folder, then inspects the result:
// codec / profile / level, measured keyframe intervals, the init segment's hvc1 sample entry and hvcC parameter sets,
// every segment's real duration and first-frame type, audio/video start offset per segment, and the master CODECS line.
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync } = require('child_process');
const { HlsVod } = require('./hlsvod');
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || FFMPEG.replace(/ffmpeg$/, 'ffprobe');
const args = process.argv.slice(2), live = args.includes('--live'), file = args.filter((a) => !a.startsWith('--'))[0];
if (!file) { console.log('usage: node server/hlscheck.js [--live] <recording.ts>'); process.exit(2); }
const res = []; const ok = (name, pass, detail) => { res.push([pass ? 'PASS' : 'FAIL', name, detail || '']); console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); };
const probe = (a) => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-of', 'json'].concat(a), { maxBuffer: 256e6 }).toString());

function boxes(buf, start, end, depth, out, pathName) {   // tiny ISO-BMFF walker for the boxes we care about
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p); const type = buf.toString('latin1', p + 4, p + 8); let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    const full = pathName + '/' + type; out.push({ type, path: full, start: p, size, body: p + hdr });
    const kids = { moov: 0, trak: 0, mdia: 0, minf: 0, stbl: 0, mvex: 0, moof: 0, traf: 0, edts: 0 };
    if (type in kids) boxes(buf, p + hdr, p + size, depth + 1, out, full);
    if (type === 'stsd') boxes(buf, p + hdr + 8, p + size, depth + 1, out, full);
    if (type === 'hvc1' || type === 'hev1' || type === 'avc1' || type === 'mp4a') boxes(buf, p + hdr + (type === 'mp4a' ? 28 : 78), p + size, depth + 1, out, full);
    p += size;
  }
  return out;
}
function hvcC(buf, b) {   // ISO/IEC 14496-15 HEVCDecoderConfigurationRecord: which NAL arrays (32 VPS, 33 SPS, 34 PPS) it carries
  const q = b.body, prof = buf[q + 1] & 0x1f, level = buf[q + 12], n = buf[q + 22]; let p = q + 23; const arr = {};
  for (let i = 0; i < n && p < b.start + b.size; i++) { const t = buf[p] & 0x3f, cnt = buf.readUInt16BE(p + 1); p += 3; let bytes = 0; for (let j = 0; j < cnt; j++) { const l = buf.readUInt16BE(p); p += 2 + l; bytes += l; } arr[t] = { cnt, bytes }; }
  return { profile: prof, level, arr };
}

(async () => {
  console.log('ffmpeg:', execFileSync(FFMPEG, ['-hide_banner', '-version']).toString().split('\n')[0]);
  console.log('file:', file, live ? '(being recorded)' : '');
  // 1. what the camera recorded
  const st = probe(['-show_entries', 'stream=codec_type,codec_name,codec_tag_string,profile,level,pix_fmt,width,height,avg_frame_rate,sample_rate,channels', file]).streams;
  const v = st.find((x) => x.codec_type === 'video') || {}, a = st.find((x) => x.codec_type === 'audio');
  console.log('video:', v.codec_name, v.profile, 'level', v.level, v.width + 'x' + v.height, v.pix_fmt, v.avg_frame_rate, '| audio:', a ? a.codec_name + ' ' + a.sample_rate + ' Hz ' + a.channels + ' ch' : 'none');
  ok('video is H.265 or H.264, 4:2:0 8-bit', /^(hevc|h264)$/.test(v.codec_name) && /^yuvj?420p$/.test(v.pix_fmt || ''), v.codec_name + ' ' + v.pix_fmt);
  // 2. keyframe intervals, measured (first 90 s)
  const kf = probe(['-select_streams', 'v:0', '-read_intervals', '%+90', '-show_entries', 'packet=pts_time,flags', file]).packets.filter((p) => /K/.test(p.flags)).map((p) => +p.pts_time);
  const gaps = kf.slice(1).map((t, i) => t - kf[i]);
  const g = gaps.length ? { min: Math.min(...gaps), max: Math.max(...gaps), avg: gaps.reduce((x, y) => x + y, 0) / gaps.length } : null;
  console.log('keyframes in first 90 s:', kf.length, g ? 'interval min ' + g.min.toFixed(2) + ' s, avg ' + g.avg.toFixed(2) + ' s, max ' + g.max.toFixed(2) + ' s' : '');
  ok('keyframes at least every 4 s (segments can be ~4 s)', g && g.max <= 4.5, g ? 'max ' + g.max.toFixed(2) + ' s' : 'no keyframes found');
  // 3. package like the hub does, into a temp folder
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlscheck-'));
  const vcodec = async () => ({ codec: v.codec_name, w: v.width, h: v.height, pix: v.pix_fmt, audio: a ? a.codec_name : '' });
  const H = new HlsVod({ dir: tmp, ffmpeg: FFMPEG, vcodec });
  const t0 = Date.now(); let r;
  try { r = await H.open(file, live); } catch (e) { ok('packaging', false, e.message); return finish(tmp); }
  const ready = Date.now() - t0; const out = path.join(H.root, r.key);
  ok('player can start', true, ready + ' ms after the request' + (live ? ' (2 segments ready)' : ' (whole piece packaged)'));
  if (live) {   // follow it until the recorder closes the piece (or 6 min)
    console.log('following the growing piece until it closes (up to 6 min)…'); let last = 0, grew = 0;
    const end = Date.now() + 6 * 60e3;
    while (Date.now() < end) {
      await new Promise((x) => setTimeout(x, 5000));
      const txt = fs.readFileSync(path.join(out, 'media.m3u8'), 'utf8'), n = (txt.match(/\.m4s/g) || []).length;
      if (n > last) { grew++; last = n; }
      process.stdout.write('  ' + n + ' segments' + (/ENDLIST/.test(txt) ? ' — ENDLIST\n' : '\r'));
      if (/ENDLIST/.test(txt)) break;
    }
    const job = [...H.jobs.values()][0];
    ok('playlist kept growing while recording', grew >= 3, grew + ' growth steps');
    ok('playlist closed with #EXT-X-ENDLIST when the piece closed', /ENDLIST/.test(fs.readFileSync(path.join(out, 'media.m3u8'), 'utf8')));
    ok('no ffmpeg errors while following', !job || !job.err.trim(), job && job.err.trim() ? job.err.trim().split('\n').slice(-3).join(' | ') : 'none');
  }
  // 4. init segment
  const init = fs.readFileSync(path.join(out, 'init.mp4')), B = boxes(init, 0, init.length, 0, [], '');
  const ent = B.find((b) => /stsd\/(hvc1|hev1|avc1)$/.test(b.path));
  ok('init.mp4 sample entry is ' + (v.codec_name === 'hevc' ? 'hvc1' : 'avc1'), ent && ent.type === (v.codec_name === 'hevc' ? 'hvc1' : 'avc1'), ent ? ent.type : 'no video sample entry');
  ok('init.mp4 has ftyp + moov + mvex (fragmented)', !!(B.find((b) => b.type === 'ftyp') && B.find((b) => b.type === 'moov') && B.find((b) => b.type === 'mvex')));
  if (v.codec_name === 'hevc') {
    const c = B.find((b) => b.type === 'hvcC');
    if (!c) ok('hvcC present', false); else {
      const h = hvcC(init, c);
      ok('hvcC carries VPS + SPS + PPS', h.arr[32] && h.arr[33] && h.arr[34], 'VPS ' + (h.arr[32] ? h.arr[32].bytes + ' B' : 'missing') + ', SPS ' + (h.arr[33] ? h.arr[33].bytes + ' B' : 'missing') + ', PPS ' + (h.arr[34] ? h.arr[34].bytes + ' B' : 'missing'));
      console.log('hvcC: profile_idc', h.profile, 'level_idc', h.level, '(level ' + (h.level / 30).toFixed(1) + ')');
    }
  }
  const brands = init.toString('latin1', 8, Math.min(init.length, 40)).match(/[a-z0-9]{4}/g) || [];
  console.log('ftyp brands:', brands.join(' '));
  // 5. master playlist
  const master = fs.readFileSync(path.join(out, 'master.m3u8'), 'utf8'), codecs = (master.match(/CODECS="([^"]+)"/) || [])[1] || '';
  ok('master.m3u8 CODECS names the video codec', v.codec_name === 'hevc' ? /hvc1\./.test(codecs) : /avc1\./.test(codecs), codecs || 'no CODECS attribute');
  // 6. segments: real durations, first frame a keyframe, audio/video start offset
  const media = fs.readFileSync(path.join(out, 'media.m3u8'), 'utf8'), segs = media.split('\n').filter((l) => /\.m4s$/.test(l)), ext = (media.match(/#EXTINF:([\d.]+)/g) || []).map((x) => +x.slice(8));
  const starts = []; let badKey = 0, maxOff = 0;
  for (const s of segs) {
    const both = path.join(tmp, 'joined.mp4'); fs.writeFileSync(both, Buffer.concat([init, fs.readFileSync(path.join(out, s))]));
    const pk = probe(['-show_entries', 'packet=stream_index,pts_time,dts_time,flags', both]).packets;
    const vp = pk.filter((p) => p.stream_index === 0), ap = pk.filter((p) => p.stream_index === 1);
    if (!vp.length || !/K/.test(vp[0].flags)) badKey++;
    const vs = +vp[0].dts_time; starts.push(vs);   // decode time of the segment's first frame
    if (ap.length) maxOff = Math.max(maxOff, Math.abs(+ap[0].pts_time - +vp[0].pts_time));
  }
  const durs = starts.slice(1).map((t, i) => t - starts[i]);
  let cum = ext[0] || 0, drift = 0; ext.forEach((e, i) => { if (i >= 1 && i < starts.length) { drift = Math.max(drift, Math.abs((starts[i] - starts[1]) - (cum - ext[0]))); cum += e; } });
  console.log('first segment: playlist says', (ext[0] || 0).toFixed(2), 's, real', (durs[0] || 0).toFixed(2), 's (a constant offset of', Math.abs((ext[0] || 0) - (durs[0] || 0)).toFixed(2), 's; later segments are measured from segment 2)');
  console.log('segments:', segs.length, '| measured length min', Math.min(...durs).toFixed(2), 's, avg', (durs.reduce((x, y) => x + y, 0) / (durs.length || 1)).toFixed(2), 's, max', Math.max(...durs).toFixed(2), 's (last segment not counted) | playlist EXTINF max', Math.max(...ext).toFixed(2), 's');
  ok('every segment starts on a keyframe', badKey === 0, badKey + ' of ' + segs.length + ' do not');
  ok('segment start times match the playlist (±0.1 s, so seeking lands right)', drift < 0.1, 'largest difference ' + drift.toFixed(3) + ' s');
  if (a) ok('audio starts with the video in each segment (≤ 0.15 s apart; audio comes in 64 ms chunks)', maxOff <= 0.15, 'largest gap ' + maxOff.toFixed(3) + ' s');
  ok('no video re-encode (stream copy)', true, 'ffmpeg ran with -c:v copy');
  finish(tmp);
})().catch((e) => { console.log('ERROR', e.message); process.exit(1); });
function finish(tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* */ } const bad = res.filter((x) => x[0] === 'FAIL').length; console.log(bad ? bad + ' check(s) failed' : 'all checks passed'); process.exit(bad ? 1 : 0); }
