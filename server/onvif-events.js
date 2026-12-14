'use strict';
// 0.7.216: doorbell presses (and the camera's own person / motion events) from RTSP cameras over ONVIF.
// Reolink doorbells report "Visitor" when the button is pressed; we subscribe once with a PullPoint and keep pulling.
// Only cameras that say they are doorbells (ONVIF model / name) are watched, so ordinary cameras cost nothing.
const crypto = require('crypto');
const EventEmitter = require('events');

const NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://www.w3.org/2005/08/addressing" xmlns:tev="http://www.onvif.org/ver10/events/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl"';

function security(user, pass) {
  if (!user) return '';
  const nonce = crypto.randomBytes(16), created = new Date().toISOString();
  const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(pass || '')])).digest('base64');
  return '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken>' +
    '<Username>' + esc(user) + '</Username><Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">' + digest + '</Password>' +
    '<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">' + nonce.toString('base64') + '</Nonce>' +
    '<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' + created + '</Created></UsernameToken></Security>';
}
function esc(s) { return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c])); }
function tag(xml, name) { const m = new RegExp('<(?:\\w+:)?' + name + '\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?' + name + '>').exec(xml); return m ? m[1].trim() : ''; }

async function soap(url, user, pass, action, body, to, timeoutMs) {
  const hdr = security(user, pass) + (to ? '<wsa:Action>' + action + '</wsa:Action><wsa:To>' + esc(to) + '</wsa:To>' : '');
  const env = '<?xml version="1.0" encoding="UTF-8"?><s:Envelope ' + NS + '><s:Header>' + hdr + '</s:Header><s:Body>' + body + '</s:Body></s:Envelope>';
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="' + action + '"' }, body: env, signal: AbortSignal.timeout(timeoutMs || 10000) });
  const t = await r.text();
  if (!r.ok || /<(?:\w+:)?Fault\b/.test(t)) throw new Error(tag(t, 'Text') || tag(t, 'Reason') || ('HTTP ' + r.status));
  return t;
}

// Topic + "true/false" out of every NotificationMessage in a PullMessages answer
function parseMessages(xml) {
  const out = [], re = /<(?:\w+:)?NotificationMessage\b[\s\S]*?<\/(?:\w+:)?NotificationMessage>/g; let m;
  while ((m = re.exec(xml))) {
    const n = m[0], topic = tag(n, 'Topic').replace(/^.*?:/, '').replace(/<[^>]+>/g, '');
    const data = tag(n, 'Data');
    const sv = /<(?:\w+:)?SimpleItem\b[^>]*Value="([^"]*)"/i.exec(data) || /Value="([^"]*)"/i.exec(data);
    const op = (/PropertyOperation="(\w+)"/i.exec(n) || [])[1] || '';
    out.push({ topic, value: sv ? /^(true|1)$/i.test(sv[1]) : null, op });
  }
  return out;
}
function kindOf(topic) {
  if (/Visitor|Doorbell|Ring\b|Call/i.test(topic)) return 'ding';
  if (/People|Person|Human/i.test(topic)) return 'person';
  if (/Motion/i.test(topic)) return 'motion';
  return null;
}

class OnvifEvents extends EventEmitter {
  constructor(cams, store) {
    super(); this.cams = cams; this.store = store; this.w = new Map();   // camId -> watcher
    this.status = {};
    setInterval(() => this.sync(), 60e3); setTimeout(() => this.sync(), 15e3);
  }
  targets() {
    return ((this.cams.cfg && this.cams.cfg.custom) || []).filter((c) => /^rtsps?:/i.test(c.url || '')).map((c) => {
      let u; try { u = new URL(c.url); } catch (e) { return null; }
      return { id: c.id, name: c.name, host: u.hostname, user: decodeURIComponent(u.username || ''), pass: decodeURIComponent(u.password || ''), onvifPort: c.onvifPort || null };
    }).filter(Boolean);
  }
  known() { return Object.assign({}, this.store.config.onvifDoorbell || {}); }   // id -> { model, port } once a camera says it is a doorbell (or false)
  sync() {
    const T = this.targets(), ids = new Set(T.map((t) => t.id));
    const now = {}; T.forEach((t) => { now[t.id] = JSON.stringify(t); });
    this.w.forEach((w, id) => { if (!ids.has(id) || JSON.stringify(w.t) !== now[id]) { w.stop = true; this.w.delete(id); } });   // gone, or its address/password changed (0.7.223)
    T.forEach((t) => { if (!this.w.has(t.id)) { const w = { t, stop: false }; this.w.set(t.id, w); this.run(w).catch(() => {}); } });
  }
  async probe(t) {   // which port answers ONVIF, and is it a doorbell?
    const K = this.known(); if (K[t.id] && Date.now() - (K[t.id].at || 0) < 7 * 864e5) return K[t.id];
    let res = { doorbell: false, at: Date.now() };
    for (const port of [t.onvifPort, 8000, 80, 2020].filter(Boolean)) {
      try {
        const x = await soap(`http://${t.host}:${port}/onvif/device_service`, t.user, t.pass, 'http://www.onvif.org/ver10/device/wsdl/GetDeviceInformation', '<tds:GetDeviceInformation/>', null, 6000);
        const model = tag(x, 'Model'), maker = tag(x, 'Manufacturer');
        res = { doorbell: /doorbell|D340|D500|DB\b/i.test(model + ' ' + t.name), model, maker, port, at: Date.now() };
        break;
      } catch (e) { res.err = e.message; }
    }
    if (!res.doorbell && /doorbell/i.test(t.name)) res.doorbell = true;   // named a doorbell by you
    const K2 = this.known(); K2[t.id] = res; this.store.saveConfig({ onvifDoorbell: K2 });
    return res;
  }
  async run(w) {
    const t = w.t, S = this.status[t.id] = this.status[t.id] || {};
    while (!w.stop) {
      try {
        const p = await this.probe(t);
        S.doorbell = !!p.doorbell; S.model = p.model || '';
        if (!p.doorbell || !p.port) { S.state = p.port ? 'not a doorbell' : 'no ONVIF answer' + (p.err ? ' (' + p.err + ')' : ''); await this.sleep(w, 6 * 3600e3); continue; }
        const ev = `http://${t.host}:${p.port}/onvif/event_service`;
        const sub = await soap(ev, t.user, t.pass, 'http://www.onvif.org/ver10/events/wsdl/EventPortType/CreatePullPointSubscriptionRequest',
          '<tev:CreatePullPointSubscription><tev:InitialTerminationTime>PT120S</tev:InitialTerminationTime></tev:CreatePullPointSubscription>', null, 8000);
        const addr = tag(tag(sub, 'SubscriptionReference'), 'Address') || ev;
        S.state = 'listening'; S.since = Date.now(); S.err = '';
        console.log('[onvif] listening for doorbell presses on', t.name);
        let renewAt = Date.now() + 60e3;
        while (!w.stop) {
          const x = await soap(addr, t.user, t.pass, 'http://www.onvif.org/ver10/events/wsdl/PullPointSubscription/PullMessagesRequest',
            '<tev:PullMessages><tev:Timeout>PT20S</tev:Timeout><tev:MessageLimit>32</tev:MessageLimit></tev:PullMessages>', addr, 30000);
          parseMessages(x).forEach((m) => this.got(t, m));
          if (Date.now() > renewAt) {
            await soap(addr, t.user, t.pass, 'http://docs.oasis-open.org/wsn/bw-2/SubscriptionManager/RenewRequest',
              '<wsnt:Renew xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2"><wsnt:TerminationTime>PT120S</wsnt:TerminationTime></wsnt:Renew>', addr, 8000).catch(() => {});
            renewAt = Date.now() + 60e3;
          }
        }
      } catch (e) {
        S.state = 'reconnecting'; S.err = e.message;
        await this.sleep(w, 10e3);
      }
    }
  }
  got(t, m) {
    const k = kindOf(m.topic); if (!k || m.value !== true || m.op === 'Initialized') return;
    const S = this.status[t.id] = this.status[t.id] || {}, now = Date.now(), last = (S.last = S.last || {});
    if (now - (last[k] || 0) < (k === 'ding' ? 8000 : 30000)) return;   // one press, not one per message
    last[k] = now;
    if (k === 'ding') { S.lastPress = now; console.log('[onvif] doorbell pressed:', t.name); }
    this.emit('event', { cam: t.id, name: t.name, kind: k, t: now, source: 'onvif' });
  }
  // backup: Reolink's "webhook" (Settings → Notifications → Webhook) posts {alarm:{type:"VISITOR",…}} — matched by the sender's address
  webhook(body, fromIp) {
    const type = String((body && body.alarm && body.alarm.type) || (body && body.type) || '').toUpperCase();
    const ip = String(fromIp || '').replace(/^::ffff:/, '');
    const t = this.targets().find((x) => x.host === ip) || (this.targets().length === 1 ? this.targets()[0] : null);
    if (!t) return { ok: false, error: 'No camera at ' + ip };
    if (type === 'TEST') return { ok: true, camera: t.name, test: true };
    const kind = /VISITOR|DOORBELL/.test(type) ? 'ding' : /PEOPLE|PERSON/.test(type) ? 'person' : /MD|MOTION/.test(type) ? 'motion' : null;
    if (kind) this.got(t, { topic: kind === 'ding' ? 'Visitor' : kind, value: true, op: 'Changed' });
    return { ok: true, camera: t.name, kind };
  }
  sleep(w, ms) { return new Promise((r) => { const end = Date.now() + ms; const tick = () => (w.stop || Date.now() >= end ? r() : setTimeout(tick, Math.min(5000, end - Date.now()))); tick(); }); }
  isDoorbell(id) { const k = this.known()[id]; return !!(k && k.doorbell); }
  info() { return this.status; }
}
module.exports = OnvifEvents;
module.exports.parseMessages = parseMessages;
module.exports.kindOf = kindOf;
