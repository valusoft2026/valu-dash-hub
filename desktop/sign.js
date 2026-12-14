'use strict';
// Signs the app and the installer with Daniel's Certum certificate (cloud key through SimplySign Desktop — connect it
// first; it stays connected about 2 hours). Same setup as Valu-Present: signtool, certificate picked by its SHA1.
// Only signs when build.bat / build-win.ps1 -Sign sets VALU_SIGN=1; otherwise the build is unsigned.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const CERT_SHA1 = 'D587945F9F45F2BC897647FFB5B2D89154872688';
const TIMESTAMP = 'http://time.certum.pl';

function findSigntool() {
  if (process.env.VALU_SIGNTOOL) return process.env.VALU_SIGNTOOL;
  const known = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\signtool.exe';
  if (fs.existsSync(known)) return known;
  const base = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  try {
    const vers = fs.readdirSync(base).filter((v) => /^10\./.test(v)).sort().reverse();
    for (const v of vers) { const p = path.join(base, v, 'x64', 'signtool.exe'); if (fs.existsSync(p)) return p; }
  } catch (e) { /* not installed */ }
  return 'signtool.exe';
}

exports.default = async function sign(config) {
  if (process.env.VALU_SIGN !== '1') return;
  const file = config.path;
  const tool = findSigntool();
  console.log('  • signing ' + path.basename(file));
  let lastErr = null;
  for (let i = 0; i < 3; i++) {                     // the timestamp server sometimes needs a second try
    try {
      execFileSync(tool, ['sign', '/sha1', CERT_SHA1, '/tr', TIMESTAMP, '/td', 'sha256', '/fd', 'sha256', '/d', 'Valu Dash', file], { stdio: 'inherit' });
      return;
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 3000)); }
  }
  throw new Error('Signing ' + path.basename(file) + ' failed. Is SimplySign Desktop connected (tray icon active)? ' + (lastErr && lastErr.message));
};
