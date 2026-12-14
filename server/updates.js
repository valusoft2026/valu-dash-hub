'use strict';
// Hub updates: the newest release zip is attached to a GitHub release of the hub repo (VALU_UPDATE_REPO), and every hub
// looks there. Nothing installs by itself — an admin presses
// Update in Settings → Backup & about → Updates. The new code is unpacked into <data>/app/<version>, checked, and
// server/boot.js starts it; if it won't start, boot.js goes back to the copy built into the image.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { cmpVer, RESTART } = require('./boot');

// Releases come from GitHub: every release of the hub repo carries a Valu-Dash-<version>-build….zip
const REPO = (process.env.VALU_UPDATE_REPO || 'valusoft2026/valu-dash-hub').replace(/^\/+|\/+$/g, '');
const PAGE = `https://github.com/${REPO}/releases`;
const WANT = /(?:^|\/)Valu-Dash-(\d+\.\d+\.\d+)(?:-build[\d.]+-(\d+))?\.zip$/i;
const MAX = 400 * 1024 * 1024;
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, Object.assign({ maxBuffer: 16 * 1024 * 1024, timeout: 180e3 }, opts), (err, out, er) => res({ ok: !err, out: String(out || ''), err: String(er || (err && err.message) || '') })));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };

class Updates {
  constructor(opts) {
    this.root = opts.root;                                     // the code that is running now
    this.baked = process.env.VALU_BAKED || opts.root;          // the code built into the image
    this.apps = path.join(opts.dataDir, 'app');
    this.current = (readJson(path.join(this.root, 'package.json')) || {}).version || '0';
    this.canInstall = process.env.VALU_BOOT === '1';           // only when boot.js started the hub (Docker); otherwise show the download
    this.last = null; this.checkedAt = 0; this.error = ''; this.busy = ''; this.progress = null;
    this.exit = opts.exit || ((code) => process.exit(code));
  }
  start() { setTimeout(() => this.check().catch(() => {}), 90e3).unref(); setInterval(() => this.check().catch(() => {}), 6 * 3600e3).unref(); }

  async check() {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=15`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'valu-dash-hub' }, signal: AbortSignal.timeout(15e3) });
      if (!r.ok) throw new Error(r.status === 403 ? 'GitHub is busy (rate limit) — try again in an hour' : 'GitHub answered ' + r.status);
      const rel = await r.json(); let best = null;
      (Array.isArray(rel) ? rel : []).filter((x) => x && !x.draft).forEach((x) => (x.assets || []).forEach((a) => {
        const m = WANT.exec(a.name || ''); if (!m) return;
        const c = { version: m[1], build: +m[2] || 0, path: a.name, size: a.size || 0, dl: a.browser_download_url, prerelease: !!x.prerelease };
        if (c.prerelease) return;
        if (!best || cmpVer(c.version, best.version) > 0 || (cmpVer(c.version, best.version) === 0 && c.build > best.build)) best = c;
      }));
      this.last = best ? Object.assign(best, { file: best.path }) : null;
      this.error = ''; this.checkedAt = Date.now();
    } catch (e) { this.error = 'Couldn’t check for updates: ' + (/timeout|abort/i.test(e.message) ? 'GitHub didn’t answer' : e.message) + '.'; this.checkedAt = Date.now(); }
    return this.status();
  }
  url(f) { return f.dl; }
  status() {
    const l = this.last, newer = !!l && cmpVer(l.version, this.current) > 0;
    return { current: this.current, installed: this.root !== this.baked, canInstall: this.canInstall, checkedAt: this.checkedAt, error: this.error, busy: this.busy, progress: this.progress,
      newer, needsRebuild: !!l && newer && this.rebuildFor === l.version, latest: l ? { version: l.version, file: l.file, size: l.size, url: this.url(l) } : null, page: PAGE,
      command: l ? `cd ~/valu-dash && unzip -o ~/Downloads/${l.file} && sudo docker compose up -d --build && sudo docker compose ps` : '' };
  }

  async install() {
    if (this.busy) throw new Error('An update is already being installed.');
    if (!this.canInstall) throw new Error('This hub can’t update itself the way it was started. Download the file and install it with the command shown.');
    await this.check();
    const l = this.last; if (this.error) throw new Error(this.error);
    if (!l || cmpVer(l.version, this.current) <= 0) throw new Error('This hub already has the newest version.');
    if (l.size > MAX) throw new Error('That file is too large to be a Valu Dash update.');
    this.busy = 'Downloading'; this.progress = { got: 0, total: l.size };
    const tmpZip = path.join(this.apps, '.download.zip'), tmpDir = path.join(this.apps, '.new'), dest = path.join(this.apps, l.version);
    try {
      fs.mkdirSync(this.apps, { recursive: true }); fs.rmSync(tmpZip, { force: true }); fs.rmSync(tmpDir, { recursive: true, force: true });
      const r = await fetch(this.url(l), { redirect: 'follow', signal: AbortSignal.timeout(15 * 60e3) });
      if (!r.ok || !r.body) throw new Error('The download failed (' + r.status + ').');
      let got = 0; const self = this;
      await pipeline(Readable.fromWeb(r.body), async function* (src) { for await (const c of src) { got += c.length; if (got > MAX) throw new Error('That file is too large to be a Valu Dash update.'); self.progress = { got, total: l.size }; yield c; } }, fs.createWriteStream(tmpZip));
      if (l.size && got !== l.size) throw new Error('The download was cut short. Try again.');

      this.busy = 'Checking';
      const names = await run('unzip', ['-Z1', tmpZip]);
      if (!names.ok) throw new Error('The downloaded file isn’t a readable zip.');
      if (names.out.split('\n').some((n) => /(^|\/)\.\.(\/|$)/.test(n) || n.startsWith('/'))) throw new Error('The downloaded file has unsafe paths and was not installed.');
      const test = await run('unzip', ['-tqq', tmpZip]); if (!test.ok) throw new Error('The downloaded file is damaged. Try again.');
      const ex = await run('unzip', ['-qo', tmpZip, 'server/*', 'public/*', 'package.json', 'package-lock.json', '-d', tmpDir]);
      if (!ex.ok && !fs.existsSync(path.join(tmpDir, 'server', 'server.js'))) throw new Error('Couldn’t unpack the update.');
      const pkg = readJson(path.join(tmpDir, 'package.json')), mine = readJson(path.join(this.baked, 'package.json')) || {};
      if (!pkg || pkg.name !== 'valu-dash' || pkg.version !== l.version) throw new Error('That file isn’t Valu Dash ' + l.version + '.');
      if (!fs.existsSync(path.join(tmpDir, 'public', 'index.html')) || !fs.existsSync(path.join(tmpDir, 'server', 'boot.js'))) throw new Error('The update is missing files and was not installed.');
      const deps = (p) => JSON.stringify(Object.keys(p.dependencies || {}).sort().map((k) => [k, p.dependencies[k]]));
      if ((+pkg.hubBase || 0) !== (+mine.hubBase || 0) || deps(pkg) !== deps(mine)) { const e = new Error('Valu Dash ' + l.version + ' changes parts the Update button can’t replace. Install it once with the command shown.'); e.rebuild = true; throw e; }
      const syn = await run(process.execPath, ['--check', path.join(tmpDir, 'server', 'server.js')]); if (!syn.ok) throw new Error('The update didn’t pass its check and was not installed.');

      this.busy = 'Installing';
      fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(tmpDir, dest);
      try { fs.symlinkSync(path.join(this.baked, 'node_modules'), path.join(dest, 'node_modules'), 'dir'); } catch (e) { /* NODE_PATH covers it */ }
      const st = readJson(path.join(this.apps, 'current.json')) || {};
      fs.writeFileSync(path.join(this.apps, 'current.json'), JSON.stringify({ version: l.version, dir: l.version, bad: (st.bad || []).filter((v) => v !== l.version), fails: 0, at: Date.now(), from: this.current }, null, 1));
      for (const d of fs.readdirSync(this.apps)) { if (/^\d+\.\d+\.\d+$/.test(d) && d !== l.version && path.join(this.apps, d) !== this.root) fs.rmSync(path.join(this.apps, d), { recursive: true, force: true }); }
      fs.rmSync(tmpZip, { force: true });
      this.busy = 'Restarting'; console.log(`[update] installed Valu Dash ${l.version}; restarting`);
      setTimeout(() => this.exit(RESTART), 1200);
      return { ok: true, version: l.version };
    } catch (e) {
      this.busy = ''; this.progress = null; fs.rmSync(tmpZip, { force: true }); fs.rmSync(tmpDir, { recursive: true, force: true });
      if (e.rebuild) this.rebuildFor = l.version;
      throw e;
    }
  }
  // what boot.js recorded: an update that wouldn't start and was put aside
  failed() { const st = readJson(path.join(this.apps, 'current.json')) || {}; return (st.bad || []).slice(-1)[0] || ''; }
}
module.exports = Updates;
