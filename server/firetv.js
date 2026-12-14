'use strict';
// Fire TV remote. Full remote (d-pad, apps, typing, power) talks to the Fire TV over your network with ADB,
// the same way Home Assistant's Android TV integration does. Without ADB the remote falls back to Alexa commands.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const IP = /^(\d{1,3}\.){3}\d{1,3}$/;
const PKG = /^[a-zA-Z][\w.]{2,120}$/;
const KEYS = {
  up: 19, down: 20, left: 21, right: 22, ok: 23, back: 4, home: 3, menu: 82,
  play: 85, rewind: 89, forward: 90, next: 87, prev: 88,
  volup: 24, voldown: 25, mute: 164, sleep: 223, wake: 224, power: 26, search: 84, settings: 176,
  inputs: 178, hdmi1: 243, hdmi2: 244, hdmi3: 245, hdmi4: 246, antenna: 242
};
// Popular Fire TV apps (package names) — installed ones are shown first.
const APPS = [
  ['Netflix', 'com.netflix.ninja', '#E50914'], ['YouTube', 'com.amazon.firetv.youtube', '#FF0000'], ['Prime Video', 'com.amazon.avod', '#00A8E1'],
  ['Disney+', 'com.disney.disneyplus', '#113CCF'], ['Hulu', 'com.hulu.plus', '#1CE783'], ['Max', 'com.wbd.stream', '#002BE7'],
  ['Peacock', 'com.peacocktv.peacockandroid', '#111111'], ['Paramount+', 'com.cbs.ott', '#0064FF'], ['Apple TV', 'com.apple.atve.amazon.appletv', '#111111'],
  ['YouTube TV', 'com.amazon.firetv.youtube.tv', '#FF0000'], ['Plex', 'com.plexapp.android', '#E5A00D'], ['Spotify', 'com.spotify.tv.android', '#1DB954'],
  ['Tubi', 'com.tubitv', '#7408FF'], ['Pluto TV', 'tv.pluto.android', '#FFF200'], ['ESPN', 'com.espn.gtv', '#C8102E'],
  ['Sling', 'com.sling', '#0F75BD'], ['Kodi', 'org.xbmc.kodi', '#17B2E7'], ['Downloader', 'com.esaba.downloader', '#F47B20']
];

class FireTV {
  constructor(store, alexa, opts) {
    this.store = store; this.alexa = alexa;
    this.home = path.join(opts.dataDir, 'adb'); try { fs.mkdirSync(this.home, { recursive: true }); } catch (e) { /* ignore */ }
    this.cache = {};
  }
  cfg() { return this.store.config.firetv || {}; }
  ip(id) { const c = this.cfg()[id]; return c && c.ip; }
  adb(args, ms) {
    return new Promise((res, rej) => {
      execFile(process.env.ADB || 'adb', args, { timeout: ms || 8000, env: Object.assign({}, process.env, { HOME: this.home }) }, (err, out, errOut) => {
        if (err && err.code === 'ENOENT') return rej(new Error('The remote helper (adb) is missing — rebuild the hub'));
        if (err) return rej(new Error(String(errOut || err.message).trim().split('\n').pop()));
        res(String(out));
      });
    });
  }
  async sh(id, args, ms) {
    const ip = this.ip(id); if (!ip) throw new Error('Set up the full remote first');
    const out = await this.adb(['-s', ip + ':5555', 'shell', ...args], ms);
    return out;
  }
  // Fire TVs take the command themselves; other TVs (TCL, Samsung…) are named in the command on any Echo.
  async sayFor(id, text) {
    if (String(id).startsWith('echo:')) return this.alexa.command(id, text);
    const ap = (this.alexa.appliances || []).find((a) => a.id === id); if (!ap) throw new Error('Unknown TV');
    const echo = this.alexa.speakers.find((x) => x.online && x.type === 'echo'); if (!echo) throw new Error('No Echo to send the command');
    const t = /^(turn (on|off) the tv)$/.test(text) ? text.replace('the tv', ap.name) : text + ' on ' + ap.name;
    return this.alexa.command(echo.id, t);
  }
  async connect(id, ip) {
    ip = String(ip || '').trim();
    if (!IP.test(ip)) throw new Error('Type the Fire TV’s IP address, like 192.168.1.42');
    const out = await this.adb(['connect', ip + ':5555'], 15000);
    if (/unauthorized|failed|refused|cannot/i.test(out)) throw new Error(/refused|cannot/i.test(out) ? 'The Fire TV said no — turn on ADB debugging (see the steps) and try again' : out.trim());
    const all = Object.assign({}, this.cfg()); all[id] = { ip }; this.store.saveConfig({ firetv: all });
    try { await this.sh(id, ['echo', 'ok'], 6000); }
    catch (e) { throw new Error('Look at the TV and choose “Always allow from this computer”, then tap Connect again'); }
    return this.status(id);
  }
  forget(id) { const all = Object.assign({}, this.cfg()); delete all[id]; this.store.saveConfig({ firetv: all }); }
  async status(id) {
    const ip = this.ip(id);
    if (!ip) return { adb: false, apps: APPS.map(([name, pkg, color]) => ({ name, pkg, color })) };
    let ok = false, current = '', installed = null;
    try {
      await this.adb(['connect', ip + ':5555'], 6000).catch(() => {});
      const w = await this.sh(id, ['dumpsys', 'window', 'windows'], 6000); ok = true;
      const m = /mCurrentFocus=.*\s([\w.]+)\//.exec(w) || /mFocusedApp=.*\s([\w.]+)\//.exec(w); current = m ? m[1] : '';
      const c = this.cache[id];
      if (c && Date.now() - c.t < 10 * 60e3) installed = c.pk;
      else { installed = (await this.sh(id, ['pm', 'list', 'packages', '-3'], 8000)).split('\n').map((l) => l.replace('package:', '').trim()).filter(Boolean); this.cache[id] = { t: Date.now(), pk: installed }; }
    } catch (e) { /* TV asleep or unplugged */ }
    const known = new Set(APPS.map((a) => a[1]));
    let apps = APPS.map(([name, pkg, color]) => ({ name, pkg, color, installed: installed ? installed.includes(pkg) || pkg === 'com.amazon.avod' : null }));
    if (installed) {
      apps = apps.filter((a) => a.installed).concat(installed.filter((p) => !known.has(p) && !/^com\.amazon\.(device|tv\.|kso|vizzini|tcomm|logan|ods|whisper)/.test(p)).slice(0, 30)
        .map((p) => ({ name: niceName(p), pkg: p, color: '#3a3f47', installed: true })));
    }
    return { adb: true, ip, reachable: ok, current, currentName: current ? (APPS.find((a) => a[1] === current) || [niceName(current)])[0] : '', apps };
  }
  async key(id, k) {
    if (this.ip(id)) {
      const code = KEYS[k]; if (code == null) throw new Error('Unknown button');
      await this.sh(id, ['input', 'keyevent', String(code)]); return;
    }
    // No ADB: say it to Alexa on that Fire TV
    const say = { inputs: 'switch input', hdmi1: 'switch to HDMI 1', hdmi2: 'switch to HDMI 2', hdmi3: 'switch to HDMI 3', hdmi4: 'switch to HDMI 4', antenna: 'switch to antenna', home: 'go home', back: 'go back', play: 'pause', rewind: 'rewind', forward: 'fast forward', volup: 'turn up the volume', voldown: 'turn down the volume', mute: 'mute', sleep: 'turn off the TV', wake: 'turn on the TV', power: 'turn off the TV', ok: 'select', up: 'scroll up', down: 'scroll down', left: 'scroll left', right: 'scroll right', next: 'next', prev: 'previous', search: 'search' }[k];
    if (!say) throw new Error('That button needs the full remote — set it up below');
    await this.sayFor(id, say);
  }
  async launch(id, pkg, name) {
    if (!PKG.test(String(pkg || ''))) throw new Error('Unknown app');
    if (this.ip(id)) { await this.sh(id, ['monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']); return; }
    await this.sayFor(id, 'open ' + String(name || niceName(pkg)).slice(0, 40));
  }
  async type(id, text) {
    text = String(text || '').slice(0, 120); if (!text) return;
    if (!this.ip(id)) { await this.sayFor(id, 'search for ' + text); return; }
    await this.sh(id, ['input', 'text', text.replace(/[^\w .,@-]/g, '').replace(/ /g, '%s')]);
  }
}
function niceName(p) { const s = String(p).split('.').filter((x) => !/^(com|org|tv|net|android|amazon|firetv|ott|app|plus|gtv)$/.test(x)).pop() || p; return s.charAt(0).toUpperCase() + s.slice(1); }

module.exports = FireTV;
