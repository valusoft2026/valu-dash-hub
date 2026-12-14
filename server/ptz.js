// Pan / tilt / zoom for ONVIF cameras (Tapo C2xx, Reolink, Amcrest, Hikvision, Dahua, most "PTZ" IP cams).
// Uses the login in the camera's address (rtsp://user:pass@ip/...). Ring has no pan/tilt API.
const crypto = require('crypto');

const cache = new Map();   // camera id -> { ptz, media, token, presets, at }

function soap(body, user, pass) {
  let sec = '';
  if (user) {
    const nonce = crypto.randomBytes(16), created = new Date().toISOString();
    const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(pass || '')])).digest('base64');
    sec = '<s:Header><Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken><Username>' + esc(user) + '</Username>' +
      '<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">' + digest + '</Password>' +
      '<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">' + nonce.toString('base64') + '</Nonce>' +
      '<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' + created + '</Created></UsernameToken></Security></s:Header>';
  }
  return '<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl">' + sec + '<s:Body>' + body + '</s:Body></s:Envelope>';
}
const esc = (x) => String(x).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
async function call(url, body, user, pass) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' }, body: soap(body, user, pass), signal: AbortSignal.timeout(5000) });
  const t = await r.text(); if (!r.ok) throw new Error('Camera said ' + r.status); return t;
}
function login(url) {
  const m = /^[a-z]+:\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?#]+)(?::(\d+))?/i.exec(url || '');
  if (!m) return null;
  return { user: m[1] ? decodeURIComponent(m[1]) : '', pass: m[2] ? decodeURIComponent(m[2]) : '', host: m[3], port: /^onvif:/i.test(url) && m[4] ? +m[4] : null };
}

async function info(id, url) {
  const hit = cache.get(id); if (hit && Date.now() - hit.at < 10 * 60e3) return hit;
  const L = login(url); if (!L) return { ptz: false };
  const ports = L.port ? [L.port] : [80, 2020, 8000, 8899, 8080, 888];
  for (const port of ports) {
    try {
      const dev = 'http://' + L.host + ':' + port + '/onvif/device_service';
      const caps = await call(dev, '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>', L.user, L.pass);
      const x = (tag) => { const m = new RegExp('<[^>]*' + tag + '>[\\s\\S]*?<[^>]*XAddr>([^<]+)<', 'i').exec(caps); return m && m[1].trim(); };
      const ptz = x('PTZ'), media = x('Media');
      if (!media) continue;
      if (!ptz) { const out = { ptz: false, at: Date.now() }; cache.set(id, out); return out; }
      const prof = await call(media, '<trt:GetProfiles/>', L.user, L.pass);
      const token = (/<[^>]*Profiles[^>]*token="([^"]+)"/i.exec(prof) || [])[1];
      if (!token) continue;
      let presets = [];
      try { const pr = await call(ptz, '<tptz:GetPresets><tptz:ProfileToken>' + esc(token) + '</tptz:ProfileToken></tptz:GetPresets>', L.user, L.pass); const re = /<[^>]*Preset[^>]*token="([^"]+)"[^>]*>[\s\S]*?<[^>]*Name>([^<]*)</gi; let m; while ((m = re.exec(pr))) presets.push({ token: m[1], name: m[2] || ('Preset ' + m[1]) }); } catch (e) { /* none */ }
      const out = { ptz: true, url: ptz, token, presets: presets.slice(0, 12), user: L.user, pass: L.pass, at: Date.now() };
      cache.set(id, out); return out;
    } catch (e) { /* try the next port */ }
  }
  const out = { ptz: false, at: Date.now() }; cache.set(id, out); return out;
}

const VEC = { left: [-0.5, 0, 0], right: [0.5, 0, 0], up: [0, 0.5, 0], down: [0, -0.5, 0], in: [0, 0, 0.5], out: [0, 0, -0.5] };
// some cameras (several Tapo firmwares) refuse ContinuousMove but accept RelativeMove: one small step at a time
async function step(c, v, k) {
  const t = '<tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken>'; k = k || 0.1;   // 0.7.206: bigger steps (was 0.06)
  await call(c.url, '<tptz:RelativeMove>' + t + '<tptz:Translation>' + (v[0] || v[1] ? '<tt:PanTilt x="' + (v[0] ? Math.sign(v[0]) * k : 0) + '" y="' + (v[1] ? Math.sign(v[1]) * k : 0) + '"/>' : '') + (v[2] ? '<tt:Zoom x="' + Math.sign(v[2]) * k + '"/>' : '') + '</tptz:Translation></tptz:RelativeMove>', c.user, c.pass);
}
async function go(c, v) {
  if (c.rel) return step(c, v);
  const t = '<tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken>';
  try { await call(c.url, '<tptz:ContinuousMove>' + t + '<tptz:Velocity><tt:PanTilt x="' + v[0] + '" y="' + v[1] + '"/>' + (v[2] ? '<tt:Zoom x="' + v[2] + '"/>' : '') + '</tptz:Velocity></tptz:ContinuousMove>', c.user, c.pass); }
  catch (e) { await step(c, v); c.rel = true; }   // remembered for this camera
}
async function move(id, url, dir, ms) {
  const c = await info(id, url); if (!c.ptz) throw new Error('This camera doesn’t move (or its login isn’t in the address)');
  const v = VEC[dir]; if (!v) throw new Error('Unknown direction');
  const t = '<tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken>';
  await go(c, v); if (c.rel) return;
  await new Promise((r) => setTimeout(r, Math.max(150, Math.min(2000, +ms || 500))));
  await call(c.url, '<tptz:Stop>' + t + '<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>', c.user, c.pass);
}
async function preset(id, url, token) {
  const c = await info(id, url); if (!c.ptz) throw new Error('This camera doesn’t move');
  await call(c.url, '<tptz:GotoPreset><tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken><tptz:PresetToken>' + esc(token) + '</tptz:PresetToken></tptz:GotoPreset>', c.user, c.pass);
}
// press-and-hold: keep moving until stop() (or 8 s, in case the "let go" never arrives)
const holds = new Map();
async function start(id, url, dir) {
  const c = await info(id, url); if (!c.ptz) throw new Error('This camera doesn’t move (or its login isn’t in the address)');
  const v = VEC[dir]; if (!v) throw new Error('Unknown direction');
  clear(id); const h = { safety: setTimeout(() => stop(id, url).catch(() => {}), 8000) }; holds.set(id, h);
  await go(c, v);
  if (holds.get(id) !== h) { if (!c.rel) await call(c.url, '<tptz:Stop><tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken><tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>', c.user, c.pass).catch(() => {}); return; }   // let go while the camera was still answering "start"
  // 0.7.206: step-only cameras (most Tapo) — the next step goes as soon as the camera answers the last one, never
  // stacked up on a timer. Stacked steps were why moving felt slow and the camera kept going after you let go.
  if (c.rel) (async () => { while (holds.get(id) === h) { try { await step(c, v, 0.12); } catch (e) { break; } } })();
}
function clear(id) { const h = holds.get(id); if (h) clearTimeout(h.safety); holds.delete(id); }
async function stop(id, url) {
  clear(id);
  const c = await info(id, url); if (!c.ptz || c.rel) return;
  await call(c.url, '<tptz:Stop><tptz:ProfileToken>' + esc(c.token) + '</tptz:ProfileToken><tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>', c.user, c.pass);
}
module.exports = { info, move, preset, start, stop };
