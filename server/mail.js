'use strict';
// Minimal SMTP sender (0.7.239) — no extra packages. Port 465 = TLS from the start; 587/25 = STARTTLS.
// Works with Gmail / iCloud / Outlook app passwords. Settings live in config.mail { host, port, user, pass, from }.
const net = require('net'), tls = require('tls'), os = require('os');

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function hdr(s) { return /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + b64(s) + '?='; }

async function send(cfg, { to, subject, text, html }) {
  if (!cfg || !cfg.host || !cfg.user || !cfg.pass) throw new Error('Email isn’t set up — add a mail server under Health → Report');
  const port = Number(cfg.port) || 465, from = cfg.from || cfg.user;
  let sock = port === 465 ? tls.connect({ host: cfg.host, port, servername: cfg.host }) : net.connect({ host: cfg.host, port });
  sock.setTimeout(20000);
  let buf = '', waiters = [];
  const onData = (d) => { buf += d.toString('utf8'); for (;;) { const m = buf.match(/(^|\r\n)(\d{3})( [^\r\n]*)?\r\n/); if (!m) break; const end = m.index + m[0].length, all = buf.slice(0, end); buf = buf.slice(end); const w = waiters.shift(); if (w) w(all); } };
  const attach = (s) => { s.on('data', onData); s.on('error', (e) => { const w = waiters.shift(); if (w) w('ERR ' + e.message); }); s.on('timeout', () => { s.destroy(); const w = waiters.shift(); if (w) w('ERR timed out'); }); };
  attach(sock);
  const read = () => new Promise((r) => waiters.push(r));
  const cmd = async (line, ok) => { if (line != null) sock.write(line + '\r\n'); const r = await read(); const last = r.trim().split('\r\n').pop() || '';
    if (/^ERR /.test(last) || !ok.test(last.slice(0, 3))) throw new Error('Mail server said: ' + last.replace(/^ERR /, '')); return r; };
  try {
    await cmd(null, /^220$/);
    let ehlo = await cmd('EHLO ' + (os.hostname() || 'valu-dash'), /^250$/);
    if (port !== 465 && /STARTTLS/i.test(ehlo)) {
      await cmd('STARTTLS', /^220$/);
      sock.removeListener('data', onData);
      sock = tls.connect({ socket: sock, servername: cfg.host }); attach(sock);
      await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
      ehlo = await cmd('EHLO ' + (os.hostname() || 'valu-dash'), /^250$/);
    }
    await cmd('AUTH LOGIN', /^334$/); await cmd(b64(cfg.user), /^334$/); await cmd(b64(cfg.pass), /^235$/);
    await cmd('MAIL FROM:<' + from.replace(/.*</, '').replace(/>.*/, '') + '>', /^250$/);
    const list = (Array.isArray(to) ? to : [to]).filter(Boolean);
    for (const t of list) await cmd('RCPT TO:<' + t + '>', /^25[01]$/);
    await cmd('DATA', /^354$/);
    const bd = 'vd' + Date.now().toString(36);
    const msg = ['From: ' + hdr('Valu Dash') + ' <' + from.replace(/.*</, '').replace(/>.*/, '') + '>', 'To: ' + list.join(', '), 'Subject: ' + hdr(subject || 'Valu Dash'), 'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="' + bd + '"', '', '--' + bd, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(text || '').replace(/.{76}/g, '$&\r\n'),
      '--' + bd, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(html || ('<pre>' + String(text || '').replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;')) + '</pre>')).replace(/.{76}/g, '$&\r\n'), '--' + bd + '--', '.'].join('\r\n');
    await cmd(msg, /^250$/);
    sock.write('QUIT\r\n'); sock.end();
    return { ok: true };
  } catch (e) { try { sock.destroy(); } catch (x) { /* gone */ } throw e; }
}
module.exports = { send };
