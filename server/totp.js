// Two-step sign-in codes (TOTP, RFC 6238): the same 6-digit codes Google Authenticator, Microsoft Authenticator,
// Apple Passwords, Authy, 1Password… show. Nothing leaves the hub; each person has their own secret.
const crypto = require('crypto');
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function b32enc(buf) { let bits = 0, v = 0, out = ''; for (const x of buf) { v = (v << 8) | x; bits += 8; while (bits >= 5) { out += A[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += A[(v << (5 - bits)) & 31]; return out; }
function b32dec(s) { s = String(s || '').toUpperCase().replace(/[^A-Z2-7]/g, ''); let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | A.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
function code(secret, t) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor((t == null ? Date.now() : t) / 30000)));
  const h = crypto.createHmac('sha1', b32dec(secret)).update(c).digest(), o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
// accepts the code for now and one step either side (clocks drift); `last` stops the same code being used twice
function verify(secret, input, last) {
  const s = String(input || '').replace(/\D/g, ''); if (s.length !== 6) return 0;
  for (const d of [0, -1, 1]) { const t = Date.now() + d * 30000, step = Math.floor(t / 30000); if (step <= (last || 0)) continue; if (crypto.timingSafeEqual(Buffer.from(code(secret, t)), Buffer.from(s))) return step; }
  return 0;
}
const newSecret = () => b32enc(crypto.randomBytes(20));
const uri = (secret, account, issuer) => 'otpauth://totp/' + encodeURIComponent(issuer + ':' + account) + '?secret=' + secret + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30';
const recovery = () => Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').replace(/(.{5})/, '$1-'));
module.exports = { code, verify, newSecret, uri, recovery, b32enc, b32dec };
