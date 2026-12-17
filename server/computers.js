'use strict';
// Computers: wake Macs and PCs with Wake-on-LAN, and put them to sleep or shut them down over SSH.
// Each computer shows up as a switch (Home screen, sequences, Alexa / Siri / Google through Matter):
// on = wake it, off = sleep or shut down. Whether it's on is checked by knocking on a few of its ports.
const dgram = require('dgram');
const HELPER_V = 8;   // bump when the helper scripts change: helpers older than this update themselves
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORTS = [22, 445, 3389, 5900, 548, 135, 139, 7000];
const OFFCMD = {
  mac: { sleep: 'pmset sleepnow', shutdown: 'sudo -n /sbin/shutdown -h now || osascript -e \'tell application "System Events" to shut down\'', restart: 'sudo -n /sbin/shutdown -r now' },
  windows: { sleep: 'rundll32.exe powrprof.dll,SetSuspendState 0,1,0', shutdown: 'shutdown /s /t 0', restart: 'shutdown /r /t 0' },
  linux: { sleep: 'systemctl suspend', shutdown: 'systemctl poweroff', restart: 'systemctl reboot' }
};
const normMac = (m) => { const h = String(m || '').replace(/[^0-9a-f]/gi, '').toLowerCase(); return h.length === 12 ? h.match(/../g).join(':') : ''; };

class Computers {
  constructor(store, dataDir, onChange) {
    this.store = store; this.dir = path.join(dataDir, 'computers'); this.onChange = onChange || (() => {});
    this.state = {};          // id -> { on, t, waking, sleeping }
    this.bootAt = Date.now();
    fs.mkdirSync(this.dir, { recursive: true });
    setInterval(() => this.pollAll(), 20e3); setTimeout(() => this.pollAll(), 5e3);
  }
  list() {
    const L = (this.store.config.computers || []).slice();
    if (L.some((c) => !c.agent)) { const F = L.map((c) => (c.agent ? c : Object.assign({}, c, { agent: crypto.randomBytes(18).toString('hex') }))); this.store.saveConfig({ computers: F }); return F.slice(); }
    return L;
  }
  get(id) { const c = this.list().find((x) => x.id === id || 'pc:' + x.id === id); if (!c) throw new Error('That computer isn’t set up'); return c; }
  handles(id) { return /^pc:/.test(String(id)) && this.list().some((c) => 'pc:' + c.id === id); }

  save(b) {
    const host = String(b.host || '').trim();
    if (!/^[\w.-]{1,120}$/.test(host)) throw new Error('Type the computer’s IP address or name');
    // adding one that's already here (same MAC or address) updates it instead of making a second copy
    if (!b.id) { const m = normMac(b.mac), same = this.list().find((x) => (m && x.mac === m) || x.host === host); if (same) b.id = same.id; }
    const c = {
      id: /^[a-z0-9]{4,20}$/.test(b.id || '') ? b.id : crypto.randomBytes(4).toString('hex'),
      name: String(b.name || '').trim().slice(0, 50) || host,
      host, mac: normMac(b.mac),
      os: ['mac', 'windows', 'linux'].includes(b.os) ? b.os : 'mac',
      off: ['sleep', 'shutdown'].includes(b.off) ? b.off : 'sleep',
      user: String(b.user || '').trim().replace(/[^\w.@\\-]/g, '').slice(0, 60),
      press: String(b.press || '').slice(0, 120),   // a SwitchBot (or any switch) that presses the power button
      agent: (this.list().find((x) => x.id === b.id) || {}).agent || crypto.randomBytes(18).toString('hex')   // the Valu Dash helper on the computer signs in with this
    };
    if ((this.list().find((x) => x.id === c.id) || {}).helped) c.helped = true;   // editing a computer keeps "it has the helper"
    const all = this.list().filter((x) => x.id !== c.id).concat([c]);
    this.store.saveConfig({ computers: all }); this.poll(c).then(() => this.onChange()); this.onChange();
    return c;
  }
  remove(id) { this.store.saveConfig({ computers: this.list().filter((x) => x.id !== id) }); delete this.state['pc:' + id]; this.onChange(); }

  // ---------- devices for the dashboard ----------
  devices() {
    return this.list().map((c) => {
      const st = this.state['pc:' + c.id] || {};
      if (this.agentOn(c)) st.on = true;
      return { id: 'pc:' + c.id, name: c.name, type: 'switch', kind: 'computer', os: c.os, on: !!st.on, online: true, direct: 'computer', wakingAt: st.waking || 0, sleepingAt: st.sleeping || 0, checkedAt: st.t || 0, helper: this.agentOn(c), helperSet: !!c.helped, hasMac: !!c.mac,
        event: st.waking ? 'Waking…' : st.sleeping ? (c.off === 'shutdown' ? 'Shutting down…' : 'Going to sleep…') : st.on ? 'Awake' : (c.off === 'shutdown' ? 'Off' : 'Asleep or off'), brand: c.os === 'mac' ? 'apple' : c.os };
    });
  }
  async control(id, patch) {
    const c = this.get(id);
    if (patch.on === true) return this.wake(c);
    if (patch.on === false) return this.off(c, c.off);
  }

  // ---------- on / off ----------
  async wake(c) {
    // A button-pusher only gets pressed when the computer is really off — so it can't turn it off by mistake
    if (c.press && this.pressDev) {
      const on = await this.poll(c);
      if (on) return { ok: true, already: true };
      await this.pressDev(c.press);
      const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { waking: Date.now(), sleeping: 0 }); this.onChange();
      this.watchFor(c, true, 120e3);
      if (!c.mac) return { ok: true };
    }
    if (!c.mac) throw new Error('Add the computer’s network (MAC) address first — Find can fill it in');
    const mac = Buffer.from(c.mac.replace(/:/g, ''), 'hex');
    const pkt = Buffer.concat([Buffer.alloc(6, 0xff)].concat(Array(16).fill(mac)));
    const targets = ['255.255.255.255'];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(c.host)) targets.push(c.host.replace(/\.\d+$/, '.255'), c.host);
    const s = dgram.createSocket('udp4');
    await new Promise((res) => s.bind(() => { s.setBroadcast(true); res(); }));
    // a few copies, on both usual ports — Wi-Fi and sleepy network cards miss single packets
    for (let i = 0; i < 3; i++) for (const t of targets) for (const port of [9, 7]) await new Promise((r) => s.send(pkt, port, t, () => r()));
    s.close();
    const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { waking: Date.now(), sleeping: 0, wantScreen: Date.now() }); this.onChange();
    if (this.agentOn(c)) this.sendAgent(c, 'wake');
    this.watchFor(c, true, 90e3);
    return { ok: true };
  }
  async off(c, how) {
    if (this.agentOn(c)) {   // the helper app is running on it: it does it itself, no SSH needed
      this.sendAgent(c, how || c.off);
      if (/sleep|shutdown|restart/.test(how || c.off || 'sleep')) this.agents[c.id].offAt = Date.now();
      const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { sleeping: Date.now(), waking: 0 }); this.onChange();
      this.watchFor(c, false, 120e3); return { ok: true, via: 'helper' };
    }
    if (!c.user && c.press && this.pressDev) {   // no SSH set up: press the button, but only if it's on
      if (!(await this.poll(c))) return { ok: true, already: true };
      await this.pressDev(c.press);
      const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { sleeping: Date.now(), waking: 0 }); this.onChange();
      this.watchFor(c, false, 120e3); return { ok: true };
    }
    // no helper yet: SSH only if it was set up on purpose; otherwise point to the helper (no user name or Remote Login needed)
    const ag = (this.agents || {})[c.id];
    if (c.helped && !(ag && ag.seen)) { const k0 = 'pc:' + c.id; this.state[k0] = Object.assign({}, this.state[k0], { on: false, sleeping: 0 }); this.onChange(); throw new Error(c.name + ' is already asleep or off — its helper isn’t answering.'); }
    if (ag && ag.seen) throw new Error('The helper on ' + c.name + ' isn’t answering (last heard ' + Math.round((Date.now() - ag.seen) / 60e3) + ' min ago) — it’s probably already asleep or off.');
    if (!c.user) throw new Error('Install the Valu Dash helper on ' + c.name + ' first — press “Install the helper”. It does Sleep and Shut down with no user name or Remote Login.');
    const cmd = (OFFCMD[c.os] || OFFCMD.mac)[how || c.off] || OFFCMD.mac.sleep;
    await this.ssh(c, cmd).catch((e) => { if (/closed by remote|Connection reset|255/.test(e.message)) return; throw new Error(e.message + ' — or skip SSH: press “Install the helper” on ' + c.name + '.'); });   // shutting down can drop the line before it answers
    const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { sleeping: Date.now(), waking: 0 }); this.onChange();
    this.watchFor(c, false, 120e3);
    return { ok: true };
  }
  watchFor(c, want, ms) {
    const k = 'pc:' + c.id, t0 = Date.now();
    const go = async () => {
      await this.poll(c);
      const st = this.state[k] || {}, ag = (this.agents || {})[c.id];
      if (want === false && ag && ag.offAt && ag.offAt >= t0 - 2000 && Date.now() - ag.offAt > 8000 && ag.seen < ag.offAt + 4000) st.on = false;   // its helper went quiet right after the command: it's asleep
      if (st.on === want || Date.now() - t0 > ms) { st.waking = 0; st.sleeping = 0; this.onChange(); return; }
      setTimeout(go, 4000);
    };
    setTimeout(go, 4000);
  }

  // ---------- the Valu Dash helper (a tiny background script on the Mac or PC) ----------
  // It keeps asking the hub "anything for me?" (one request at a time, answered within 25 s), so the hub knows
  // it's awake, and can tell it to sleep, shut down, restart or lock — no SSH, no passwords, no open ports.
  byToken(t) { return this.list().find((c) => c.agent && t && c.agent.length === String(t).length && crypto.timingSafeEqual(Buffer.from(c.agent), Buffer.from(String(t)))); }
  agentOn(c) { const a = (this.agents || {})[c.id]; if (!a) return false;
    if (a.dark) return false;   // a Mac checking in from a dark wake (asleep, screen off, waking briefly for upkeep) is asleep
    // told to sleep / shut down and silent since: it's gone — don't keep calling it awake for another 45 s
    if (a.offAt && a.seen < a.offAt + 4000 && Date.now() - a.offAt > 8000) return false;
    return Date.now() - a.seen < 45e3; }
  sendAgent(c, cmd) {
    this.agents = this.agents || {}; const a = this.agents[c.id] = this.agents[c.id] || { seen: 0, q: [] };
    a.q.push(cmd);
    if (a.res) { const r = a.res; a.res = null; clearTimeout(a.t); r(a.q.shift()); }
  }
  agentPoll(token, info) {
    let c = this.byToken(token);
    if (!c && /^[0-9a-f]{20,64}$/.test(String(token || ''))) {
      // a helper with a key we don't know (the computer was added again, or removed and re-added): if it clearly
      // belongs to one computer here — same address, or same name — give that computer this helper's key
      const nm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const ip = String((info && info.ip) || '').replace(/^::ffff:/, '');
      const free = this.list().filter((x) => !this.agentOn(x)), byIp = free.filter((x) => ip && x.host === ip), byName = free.filter((x) => info && info.name && nm(x.name) === nm(decodeURIComponent(info.name)));
      const both = byIp.filter((x) => byName.includes(x));
      const byOs = free.filter((x) => info && info.os && x.os === info.os);   // e.g. the only Windows PC here without a helper
      const cand = both.length === 1 ? both : byIp.length === 1 ? byIp : byName.length === 1 ? byName : byOs.length === 1 ? byOs : [];
      if (cand.length === 1) { c = cand[0]; c.agent = String(token); this.store.saveConfig({ computers: this.list().map((x) => (x.id === c.id ? c : x)) }); }
      else { this.strays = this.strays || {}; this.strays[token] = { t: Date.now(), name: info && info.name, ip, os: info && info.os, key: String(token) }; }
    }
    if (!c) return Promise.reject(new Error('Unknown helper'));
    this.agents = this.agents || {}; const a = this.agents[c.id] = this.agents[c.id] || { seen: 0, q: [] };
    const was = this.agentOn(c); a.seen = Date.now(); a.info = info || {}; a.dark = !!(info && info.full === '0');
    if (!c.helped && !(info && info.probe)) this.store.saveConfig({ computers: this.list().map((x) => x.id === c.id ? Object.assign({}, x, { helped: true }) : x) });   // remember this computer has the helper, so silence later means asleep (not "install the helper")
    if (!was && !a.dark) { const k = 'pc:' + c.id; this.state[k] = Object.assign({}, this.state[k], { on: true, waking: 0 }); this.onChange(); }
    if (info && info.probe) return Promise.resolve('ok');   // the installer checking it can reach the hub
    if (info && +info.v < HELPER_V && (!a.updAt || Date.now() - a.updAt > 10 * 60e3)) { a.updAt = Date.now(); return Promise.resolve('update'); }
    const stw = this.state['pc:' + c.id];
    if (stw && stw.wantScreen) { const fresh = Date.now() - stw.wantScreen < 180e3; stw.wantScreen = 0; if (fresh && a.q.indexOf('wake') < 0) a.q.push('wake'); }
    if (a.res) { const r = a.res; a.res = null; clearTimeout(a.t); r(''); }
    if (a.q.length) return Promise.resolve(a.q.shift());
    if (a.dark) return Promise.resolve('');   // 0.7.235: never hold a sleeping Mac's check-in open — the late answer would wake it
    return new Promise((res) => { a.res = res; a.t = setTimeout(() => { if (a.res === res) { a.res = null; res(''); } }, 25e3); });
  }
  // "That helper is this computer": give the computer the helper's key
  adopt(key, id) {
    const c = this.get(id); if (!/^[0-9a-f]{20,64}$/.test(String(key || ''))) throw new Error('Unknown helper');
    c.agent = String(key); this.store.saveConfig({ computers: this.list().map((x) => (x.id === c.id ? c : x)) });
    if (this.strays) delete this.strays[key];
    this.onChange(); return { ok: true };
  }
  installer(token, os, hub) {
    const c = this.byToken(token); if (!c) throw new Error('Unknown helper');
    hub = String(hub).replace(/\/+$/, '');
    if (os === 'windows') return `# Valu Dash helper for ${c.name} — lets Valu Dash sleep, shut down, restart or lock this PC, and see that it's awake.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'ValuDash'; New-Item -ItemType Directory -Force -Path $dir | Out-Null
$f = Join-Path $dir 'helper.ps1'
@'
$hub = '${hub}'; $t = '${c.agent}'
while ($true) {
  try { $c = Invoke-RestMethod -Uri "$hub/api/agent/poll?t=$t&os=windows&v=${HELPER_V}&name=$env:COMPUTERNAME" -TimeoutSec 40 } catch { Start-Sleep 8; continue }
  try {
  switch ("$c") {
    'update'   { $u = "$hub/api/agent/install.ps1?t=$t&hub=$([uri]::EscapeDataString($hub))"; Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command Start-Sleep 3; irm '$u' | iex"; exit }
    'sleep'    {
      # Most new PCs (and mini PCs) use Modern Standby: there is no S3 sleep, and the old "suspend" call hibernates
      # instead (power light off, network card off, can't wake). Turning the screen off is how Windows itself
      # enters Modern Standby, with the network card still listening for Wake-on-LAN.
      if ((powercfg /a | Out-String) -match 'S0 Low Power Idle') {
        Add-Type -Namespace VD -Name P -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(int h, int m, int w, int l);' -ErrorAction SilentlyContinue
        [VD.P]::PostMessage(0xFFFF, 0x0112, 0xF170, 2) | Out-Null   # PostMessage, not SendMessage: SendMessage to every window waits for each one, and one hung window froze the helper for good
      } else { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false) | Out-Null }
    }
    'wake'     {
      Add-Type -Namespace VD -Name Q -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e); [DllImport("user32.dll")] public static extern bool PostMessage(int h, int m, int w, int l);' -ErrorAction SilentlyContinue
      [VD.Q]::mouse_event(1, 1, 0, 0, 0); [VD.Q]::mouse_event(1, -1, 0, 0, 0); [VD.Q]::PostMessage(0xFFFF, 0x0112, 0xF170, -1) | Out-Null
    }
    'shutdown' { Stop-Computer -Force }
    'restart'  { Restart-Computer -Force }
    'lock'     { rundll32.exe user32.dll,LockWorkStation }
  }
  } catch { Start-Sleep 2 }   # a command that fails must never stop the helper
}
'@ | Set-Content -Encoding UTF8 $f
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \`"$f\`""
$tr = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"
$st = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
try { Stop-ScheduledTask -TaskName 'Valu Dash helper' -ErrorAction SilentlyContinue } catch {}
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*ValuDash*helper.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Register-ScheduledTask -TaskName 'Valu Dash helper' -Action $a -Trigger $tr -Settings $st -Force | Out-Null
Start-ScheduledTask -TaskName 'Valu Dash helper'
Write-Host 'Valu Dash helper is running. It starts by itself when you sign in.' -ForegroundColor Green
`;
    return `#!/bin/bash
# Valu Dash helper for ${c.name} — lets Valu Dash sleep, shut down, restart or lock this Mac, and see that it's awake.
set -e
D="$HOME/Library/Application Support/ValuDash"; mkdir -p "$D"
cat > "$D/helper.sh" <<'EOS'
#!/bin/bash
HUB='${hub}'; T='${c.agent}'
NAME=$(scutil --get ComputerName 2>/dev/null | LC_ALL=C tr -c "A-Za-z0-9._-" "-")   # plain letters only: a name with a curly apostrophe (“Mom’s Mac mini”) made every check-in fail
while true; do
  # asleep Macs wake for a few seconds now and then with the screen off ("dark wake", Power Nap / network upkeep);
  # tell the hub, so those check-ins don't count as "awake"
  FULL=1; S=$(pmset -g systemstate 2>/dev/null); case "$S" in *Capabilities*) case "$S" in *Graphics*) FULL=1 ;; *) FULL=0 ;; esac ;; esac
  # v8: asleep (dark wake) → say nothing. An open check-in answered by the hub 25 s later is network traffic that woke the
  # Mac again, so it kept waking itself all night. Silence tells the hub it's asleep; Wake-on-LAN still wakes it.
  [ "$FULL" = 0 ] && { sleep 20; continue; }
  C=$(curl -fsS -m 40 "$HUB/api/agent/poll?t=$T&os=mac&v=${HELPER_V}&name=$NAME&full=$FULL" 2>/dev/null) || { sleep 8; continue; }
  case "$C" in
    update) curl -fsSL "$HUB/api/agent/install.sh?t=$T&hub=$HUB" -o /tmp/vd-helper-update.sh && VD_UPDATE=1 /bin/bash /tmp/vd-helper-update.sh; exit 0 ;;
    wake) caffeinate -u -t 10 >/dev/null 2>&1 & ;;
    sleep) pmset sleepnow ;;
    shutdown) osascript -e 'tell application "loginwindow" to «event aevtrsdn»' ;;
    restart) osascript -e 'tell application "loginwindow" to «event aevtrrst»' ;;
    lock) pmset displaysleepnow ;;
  esac
done
EOS
chmod +x "$D/helper.sh"
[ -n "$VD_UPDATE" ] && exit 0   # self-update: launchd restarts the helper on the new script
P="$HOME/Library/LaunchAgents/com.valusoft.valudash.helper.plist"; mkdir -p "$HOME/Library/LaunchAgents"
cat > "$P" <<EOP
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.valusoft.valudash.helper</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$D/helper.sh</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>
EOP
launchctl bootout gui/$(id -u) "$P" 2>/dev/null || true
launchctl bootstrap gui/$(id -u) "$P"
# check it really works: it's running, and this Mac can reach the hub
sleep 1
launchctl print gui/$(id -u)/com.valusoft.valudash.helper >/dev/null 2>&1 || { echo "The helper didn't start (launchd refused it)."; exit 3; }
if ! curl -fsS -m 10 "${hub}/api/agent/poll?t=${c.agent}&os=mac&probe=1" >/dev/null 2>&1; then
  echo "Installed, but this Mac can't reach ${hub} — check it opens in Safari on this Mac."; exit 2
fi
echo "Valu Dash helper is running and connected. It starts by itself when you log in."
`;
  }

  // ---------- SSH ----------
  keyFile() { return path.join(this.dir, 'id_ed25519'); }
  async publicKey() {
    const f = this.keyFile();
    if (!fs.existsSync(f)) await new Promise((res, rej) => execFile('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'valu-dash', '-f', f], (e) => (e ? rej(new Error('Couldn’t make a key: ' + e.message)) : res())));
    return fs.readFileSync(f + '.pub', 'utf8').trim();
  }
  ssh(c, cmd) {
    if (!c.user) return Promise.reject(new Error('Add the user name to sign in to ' + c.name + ' with'));
    return this.publicKey().then(() => new Promise((res, rej) => {
      execFile('ssh', ['-i', this.keyFile(), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=' + path.join(this.dir, 'known_hosts'), c.user + '@' + c.host, cmd],
        { timeout: 20e3 }, (e, out, err) => {
          if (!e) return res(String(out).trim());
          const m = String(err || e.message);
          if (/Permission denied/.test(m)) return rej(new Error(c.name + ' said no — add the Valu Dash key to it (see the steps)'));
          if (/timed out|No route|Connection refused/.test(m)) return rej(new Error(c.name + ' didn’t answer — is it awake, and is Remote Login / OpenSSH turned on?'));
          rej(new Error(m.split('\n').filter(Boolean).pop() || 'SSH failed'));
        });
    }));
  }
  async test(id) {
    const c = this.get(id);
    if (this.agentOn(c)) return { ok: true, said: 'the Valu Dash helper is connected' };
    if (!c.user) throw new Error('The helper on ' + c.name + ' isn’t connected yet — press “Install the helper” (no user name needed).');
    const out = await this.ssh(c, 'hostname'); return { ok: true, said: out };
  }

  // ---------- is it on? ----------
  knock(host, port) {
    return new Promise((res) => {
      const s = net.connect({ host, port, timeout: 1200 });
      const done = (v) => { s.destroy(); res(v); };
      s.on('connect', () => done(true)); s.on('timeout', () => done(false));
      s.on('error', (e) => done(e.code === 'ECONNREFUSED'));   // "refused" still means something answered
    });
  }
  async poll(c) {
    // 0.7.235: a computer with the helper is never knocked on. Knocking on its file-sharing / screen-sharing / SSH /
    // AirPlay ports every 20 seconds woke a sleeping Mac each time (Wake for network access + the Bonjour sleep proxy),
    // over and over all night ("DarkWake"), and left it sluggish when someone sat down. The helper's own check-ins say
    // whether it's awake. Computers without the helper are knocked once a minute, not every 20 seconds.
    const k0 = 'pc:' + c.id;
    if (c.helped) {
      const on = !!this.agentOn(c) && !((this.agents || {})[c.id] || {}).dark, was0 = this.state[k0] && this.state[k0].on;
      if (Date.now() - this.bootAt < 60e3 && !this.agentOn(c)) return was0;   // give helpers a minute to check in after the hub starts
      this.state[k0] = Object.assign({}, this.state[k0], { on, t: Date.now() }); if (was0 !== on) this.onChange(); return on;
    }
    if (this.state[k0] && this.state[k0].t && Date.now() - this.state[k0].t < 55e3 && !this.state[k0].waking) return this.state[k0].on;
    const r = await Promise.all(PORTS.map((p) => this.knock(c.host, p)));
    const k = 'pc:' + c.id, was = this.state[k] && this.state[k].on, ag = (this.agents || {})[c.id];
    let on = r.some(Boolean);
    if (c.helped && !this.agentOn(c) && Date.now() - this.bootAt > 60e3) on = false;   /* it has the helper and the helper is silent: asleep or off (give helpers a minute to check in after the hub restarts) */
    if (ag && ag.offAt && ag.seen < ag.offAt + 4000 && Date.now() - ag.offAt > 8000) on = false;   // put to sleep through its helper and the helper hasn't come back: asleep, even if its network card still answers
    this.state[k] = Object.assign({}, this.state[k], { on, t: Date.now() });
    if (on && !c.mac) { const m = this.arp(c.host); if (m) this.store.saveConfig({ computers: this.list().map((x) => x.id === c.id ? Object.assign({}, x, { mac: m }) : x) }); }
    if (was !== on) this.onChange();
    return on;
  }
  pollAll() { this.list().forEach((c) => this.poll(c).catch(() => {})); }
  arp(host) {
    try {
      const t = fs.readFileSync('/proc/net/arp', 'utf8');
      const row = t.split('\n').map((l) => l.trim().split(/\s+/)).find((x) => x[0] === host);
      return row && normMac(row[3]) && row[3] !== '00:00:00:00:00:00' ? normMac(row[3]) : '';
    } catch (e) { return ''; }
  }
  async find(host) {
    host = String(host || '').trim();
    if (!/^[\w.-]{1,120}$/.test(host)) throw new Error('Type the computer’s IP address first');
    let ip = host;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) { try { ip = (await require('dns').promises.lookup(host, 4)).address; } catch (e) { throw new Error('Couldn’t find ' + host + ' on the network'); } }
    const on = (await Promise.all(PORTS.map((p) => this.knock(ip, p)))).some(Boolean);
    const mac = this.arp(ip);
    if (!mac) throw new Error(on ? 'It answered, but its MAC address didn’t show — type it in' : 'It didn’t answer — wake it up and try again');
    return { mac, ip, on };
  }
  info() {
    const strays = Object.values(this.strays || {}).filter((x) => Date.now() - x.t < 120e3);
    return { strays, computers: this.list().map((c) => Object.assign({}, c, this.state['pc:' + c.id] || {}, { helper: this.agentOn(c), helperSeen: ((this.agents || {})[c.id] || {}).seen || 0, helperInfo: ((this.agents || {})[c.id] || {}).info || null, on: (this.state['pc:' + c.id] || {}).on || this.agentOn(c) })) };
  }
}
module.exports = Computers;
