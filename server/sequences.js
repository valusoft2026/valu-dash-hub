'use strict';
// Sequences: "when this happens, and only if that's true, do these things in order".
// Starts: a button / Alexa (through the Matter bridge later), a time, sunrise/sunset, a temperature crossing a line
// (inside, outside, both or either), a device changing, a camera seeing someone, every N minutes.
// Steps: control devices, set the heat, run one or more Alexa routines, tell Alexa something, announce, wait,
// open/close the garage, notify your phone, run another sequence.
const crypto = require('crypto'), fs = require('fs'), path = require('path');
const EventEmitter = require('events');

const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => pad(d.getHours()) + ':' + pad(d.getMinutes());
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
const OPS = { '<=': (a, b) => a <= b, '>=': (a, b) => a >= b, '<': (a, b) => a < b, '>': (a, b) => a > b, '=': (a, b) => Math.round(a) === Math.round(b) };

class Sequences extends EventEmitter {
  /** o: { store, devices(), routines(), control(id, patch), routine(id), announce(text, ids), alexa(text), phone(text), weather(), llm: { url(), model() } } */
  constructor(o) {
    super(); Object.assign(this, o);
    this.edge = {};          // last true/false of each edge trigger
    this.running = new Map(); // sequence id -> started at
    this.lastMinute = '';
    setInterval(() => this.tick().catch((e) => console.log('[seq]', e.message)), 20e3);
    setTimeout(() => this.tick().catch(() => {}), 8e3);
  }
  list() { return (this.store.config.sequences || []).slice(); }
  get(id) { const s = this.list().find((x) => x.id === id); if (!s) throw new Error('That sequence isn’t there any more'); return s; }
  log() { return (this.store.config.seqLog || []).slice(-60).reverse(); }

  save(seq) {
    const s = this.clean(seq), all = this.list(), i = all.findIndex((x) => x.id === s.id);
    if (i >= 0) { s.lastRun = all[i].lastRun; s.lastResult = all[i].lastResult; s.created = all[i].created; s.edited = Date.now(); all[i] = s; } else { s.created = Date.now(); all.push(s); }
    this.store.saveConfig({ sequences: all }); this.emit('update'); return s;
  }
  remove(id) { this.store.saveConfig({ sequences: this.list().filter((x) => x.id !== id) }); this.emit('update'); }
  setOn(id, on) { const all = this.list().map((x) => x.id === id ? Object.assign({}, x, { on: !!on }) : x); this.store.saveConfig({ sequences: all }); this.emit('update'); }

  clean(q) {
    q = q || {};
    const T = ['manual', 'time', 'sun', 'temp', 'device', 'camera', 'every', 'lefton'], C = ['temp', 'device', 'time', 'days'], A = ['device', 'room', 'thermostat', 'routine', 'alexa', 'announce', 'wait', 'garage', 'phone', 'sequence', 'leftoff'];
    const days = (d) => Array.isArray(d) ? d.map(Number).filter((x) => x >= 0 && x <= 6) : [];
    const where = (w) => ['inside', 'outside', 'both', 'either'].includes(w) ? w : 'inside';
    const op = (x) => OPS[x] ? x : '<=';
    const time = (t) => /^\d{1,2}:\d{2}$/.test(String(t || '')) ? String(t).padStart(5, '0') : '07:00';
    const acts = (L) => (Array.isArray(L) ? L : []).filter((a) => a && A.includes(a.a)).slice(0, 40).map((a) => {
        switch (a.a) {
          case 'device': { const o = { a: 'device', id: String(a.id || '') }; if (a.on != null) o.on = !!a.on; if (a.level != null) o.level = Math.max(1, Math.min(100, num(a.level, 100))); if (/^#[0-9a-f]{6}$/i.test(a.color || '')) o.color = a.color; if (a.kelvin != null) o.kelvin = num(a.kelvin, 2700);
            const sc = a.scene; if (sc && typeof sc === 'object' && ['govee', 'wled', 'wledfx', 'look', 'lifx'].includes(sc.k)) o.scene = { k: sc.k, v: sc.k === 'govee' ? sc.v : String(sc.v == null ? '' : sc.v).slice(0, 200), diy: !!sc.diy, name: String(sc.name || '').slice(0, 80), dev: sc.dev ? String(sc.dev).slice(0, 300) : undefined };
            return o; }
          case 'room': { const o = { a: 'room', id: String(a.id || ''), what: ['lights', 'plugs', 'all'].includes(a.what) ? a.what : 'lights', on: a.on !== false }; if (a.level != null && o.on) o.level = Math.max(1, Math.min(100, num(a.level, 100))); if (/^#[0-9a-f]{6}$/i.test(a.color || '') && o.on) o.color = a.color; return o; }
          case 'thermostat': { const o = { a: 'thermostat', id: String(a.id || ''), target: Math.max(45, Math.min(95, num(a.target, 72))) }; if (['heat', 'cool', 'auto', 'off', 'eco'].includes(a.mode)) o.mode = a.mode; return o; }
          case 'routine': return { a: 'routine', id: String(a.id || '') };
          case 'alexa': return { a: 'alexa', text: String(a.text || '').slice(0, 300) };
          case 'announce': return { a: 'announce', text: String(a.text || '').slice(0, 300), ids: Array.isArray(a.ids) ? a.ids.map(String).slice(0, 30) : [] };
          case 'wait': return { a: 'wait', min: Math.max(0.1, Math.min(240, num(a.min, 1))) };
          case 'garage': return { a: 'garage', id: String(a.id || ''), open: !!a.open };
          case 'phone': return { a: 'phone', text: String(a.text || '').slice(0, 200) };
          case 'leftoff': return { a: 'leftoff' };
          default: return { a: 'sequence', id: String(a.id || '') };
        }
      });
    return {
      id: q.id && /^[a-z0-9]{4,20}$/.test(q.id) ? q.id : 's' + crypto.randomBytes(5).toString('hex'),
      name: String(q.name || 'New sequence').slice(0, 60),
      on: q.on !== false,
      asSwitch: !!q.asSwitch,   // also shows as a switch in a room, with its devices' pictures
      room: q.room ? String(q.room).slice(0, 40) : '',
      cooldown: Math.max(0, Math.min(1440, num(q.cooldown, 10))),
      late: Math.max(0, Math.min(720, num(q.late, 180))),   // 0.7.243: if the hub was off at its start time, still start it up to this many minutes late (0 = never)
      sFrom: md(q.sFrom), sTo: md(q.sTo),   // seasonal: only runs by itself between these dates (MM-DD), every year
      match: q.match === 'any' ? 'any' : 'all',
      triggers: (Array.isArray(q.triggers) ? q.triggers : []).filter((t) => t && T.includes(t.t)).slice(0, 12).map((t) => {
        switch (t.t) {
          case 'time': return { t: 'time', at: time(t.at), days: days(t.days) };
          case 'sun': return { t: 'sun', which: t.which === 'sunrise' ? 'sunrise' : 'sunset', offset: Math.max(-180, Math.min(180, num(t.offset, 0))), days: days(t.days) };
          case 'temp': return { t: 'temp', where: where(t.where), op: op(t.op), value: num(t.value, 70) };
          case 'device': return { t: 'device', id: String(t.id || ''), state: String(t.state || 'on') };
          case 'camera': return { t: 'camera', cam: String(t.cam || ''), group: ['person', 'vehicle', 'package', 'animal', 'doorbell', 'motion'].includes(t.group) ? t.group : 'person' };
          case 'every': return { t: 'every', minutes: Math.max(5, Math.min(1440, num(t.minutes, 30))) };
          case 'lefton': return { t: 'lefton', room: String(t.room || '').slice(0, 40), id: String(t.id || '').slice(0, 200), what: ['lights', 'plugs', 'all'].includes(t.what) ? t.what : 'lights', minutes: Math.max(1, Math.min(1440, num(t.minutes, 60))) };
          default: return { t: 'manual' };
        }
      }),
      conditions: (Array.isArray(q.conditions) ? q.conditions : []).filter((c) => c && C.includes(c.c)).slice(0, 12).map((c) => {
        switch (c.c) {
          case 'temp': return { c: 'temp', where: where(c.where), op: op(c.op), value: num(c.value, 70) };
          case 'device': return { c: 'device', id: String(c.id || ''), state: String(c.state || 'on') };
          case 'time': return { c: 'time', from: time(c.from), to: time(c.to || '23:59') };
          default: return { c: 'days', days: days(c.days) };
        }
      }),
      actions: acts(q.actions),
      undo: ['reverse', 'restore', 'off', 'actions', 'none'].includes(q.undo) ? q.undo : 'restore',
      autoOff: q.autoOff && q.autoOff.k === 'time' && /^\d{2}:\d{2}$/.test(q.autoOff.at || '') ? { k: 'time', at: q.autoOff.at } : q.autoOff && q.autoOff.k === 'after' && +q.autoOff.min > 0 ? { k: 'after', min: Math.min(24 * 60, Math.round(+q.autoOff.min)) } : null,
      offActions: acts(q.offActions).filter((a) => a.a !== 'wait')
    };
  }

  // ---------- reading the house ----------
  async temps() {
    const th = this.devices().filter((d) => (d.type === 'thermostat' || d.type === 'sensor') && typeof d.temp === 'number');
    const inside = th.length ? th.reduce((a, d) => a + d.temp, 0) / th.length : null;
    let outside = null; try { const w = await this.weather(); outside = w && w.current ? w.current.temperature_2m : null; } catch (e) { /* no internet */ }
    return { inside, outside };
  }
  tempTrue(x, T) {
    const f = OPS[x.op], i = T.inside != null && f(T.inside, x.value), o = T.outside != null && f(T.outside, x.value);
    return x.where === 'inside' ? i : x.where === 'outside' ? o : x.where === 'both' ? i && o : i || o;
  }
  devState(d) {
    if (!d) return null;
    if (d.type === 'lock') return d.kind === 'garage' ? (d.locked ? 'closed' : 'open') : (d.locked ? 'locked' : 'unlocked');
    if (d.type === 'sensor') return d.open === true ? 'open' : d.open === false ? 'closed' : d.motion ? 'motion' : d.on ? 'on' : 'off';
    return d.on ? 'on' : 'off';
  }
  devTrue(x) { const d = this.devices().find((v) => v.id === x.id); return this.devState(d) === x.state; }
  inTime(from, to, now) { const t = hm(now); return from <= to ? t >= from && t <= to : t >= from || t <= to; }
  async check(seq, T) {
    if (!seq.conditions.length) return true;
    T = T || await this.temps(); const now = new Date();
    const r = seq.conditions.map((c) => c.c === 'temp' ? this.tempTrue(c, T) : c.c === 'device' ? this.devTrue(c) : c.c === 'time' ? this.inTime(c.from, c.to, now) : !c.days.length || c.days.includes(now.getDay()));
    return seq.match === 'any' ? r.some(Boolean) : r.every(Boolean);
  }

  // ---------- watching for starts ----------
  async tick() {
    const now = new Date(), due = this.dueMinutes(now), newMinute = due.length > 0;
    const at = (hhmm, days) => due.some((m) => hm(m) === hhmm && (!days || !days.length || days.includes(m.getDay())));
    const when = (hhmm, days) => { for (let i = due.length - 1; i >= 0; i--) { const m = due[i]; if (hm(m) === hhmm && (!days || !days.length || days.includes(m.getDay()))) return m; } return null; };   // the latest matching minute
    // a run that never finished (a device that stopped answering) must not block every later start
    this.running.forEach((t0, rid) => { const rs = this.list().find((x) => x.id === rid), waitMin = rs ? rs.actions.reduce((a, x) => a + (x.a === 'wait' ? +x.min || 0 : 0), 0) : 0; if (Date.now() - t0 > (waitMin + 5) * 60e3) { this.running.delete(rid); console.log('[seq] cleared a stuck run of', rs ? rs.name : rid); } });
    // turn off by itself (0.7.114): every run of a sequence with "turn off at / after" sets a timer that is saved with the
    // hub's settings. It fires even if Valu Dash has since decided the sequence is off (a device that reports its state
    // late or wrong used to cancel it), and after a restart it still fires if it came due while the hub was down (< 12 h).
    const TM = this.timers();
    Object.keys(TM).forEach((id) => { const tm = TM[id]; if (!tm || Date.now() < tm.due) return;
      this.setTimer(id, null);
      if (!this.list().some((x) => x.id === id)) return;
      if (Date.now() - tm.due > 12 * 3600e3) return this.logLine(id, tm.name || id, tm.why, 'Skipped — the hub was off when it was due');
      this.stop(id, tm.why + (Date.now() - tm.due > 120e3 ? ' (late: the hub was busy or restarting)' : ''), { timed: true }).catch((e) => console.log('[seq] timed off', e.message)); });
    const seqs = this.list().filter((s) => s.on && s.triggers.some((t) => t.t !== 'manual'));
    if (!seqs.length) return;
    // how long each thing has been on (for "left on" starts)
    this.onSince = this.onSince || {}; this.leftDone = this.leftDone || {}; this.leftCtx = this.leftCtx || {};
    const ALL = this.devices().filter((d) => d.kind !== 'group' && d.kind !== 'sequence');
    ALL.forEach((d) => { if (d.on) { if (!this.onSince[d.id]) this.onSince[d.id] = Date.now(); } else { delete this.onSince[d.id]; Object.keys(this.leftDone).forEach((k) => { if (k.endsWith('|' + d.id)) delete this.leftDone[k]; }); } });
    let T = null, W = null;
    for (const s of seqs) {
      let fire = null;
      for (let i = 0; i < s.triggers.length && !fire; i++) {
        const t = s.triggers[i], key = s.id + ':' + i + ':' + JSON.stringify(t);
        if (t.t === 'time' && newMinute) { const w = when(t.at, t.days); if (w && !(s.lastRun && s.lastRun >= w.getTime() - 60e3)) fire = this.lateOk(s, w, 'at ' + t.at); }
        else if (t.t === 'sun' && newMinute) {
          if (!W) { try { W = await this.weather(); } catch (e) { W = {}; } }
          const iso = W && W.daily && W.daily[t.which] && W.daily[t.which][0];
          if (iso) { const sa = new Date(new Date(iso).getTime() + t.offset * 60e3), w = when(hm(sa), t.days); if (w && !(s.lastRun && s.lastRun >= w.getTime() - 60e3)) fire = this.lateOk(s, w, t.which); }
        } else if (t.t === 'every' && newMinute) { if (!s.lastRun || Date.now() - s.lastRun >= t.minutes * 60e3 - 30e3) fire = 'every ' + t.minutes + ' min'; }
        else if (t.t === 'lefton') {
          const hit = ALL.filter((d) => d.on && (t.id ? d.id === t.id : (!t.room || d.room === t.room) && (t.what === 'all' ? ['light', 'plug', 'fan', 'switch'].includes(d.type) : t.what === 'plugs' ? d.type === 'plug' : d.type === 'light'))
            && Date.now() - (this.onSince[d.id] || Date.now()) >= t.minutes * 60e3 && !this.leftDone[s.id + '|' + d.id]);
          if (hit.length) { hit.forEach((d) => { this.leftDone[s.id + '|' + d.id] = 1; }); this.leftCtx[s.id] = hit.map((d) => d.id); fire = 'left on: ' + hit.slice(0, 3).map((d) => d.name).join(', ') + (hit.length > 3 ? ' +' + (hit.length - 3) : ''); }
        }
        else if (t.t === 'temp' || t.t === 'device') {
          let v; if (t.t === 'temp') { T = T || await this.temps(); v = this.tempTrue(t, T); } else v = this.devTrue(t);
          const was = this.edge[key]; this.edge[key] = v;
          if (v && was === false) fire = t.t === 'temp' ? 'temperature' : 'device changed';
        }
      }
      if (fire && fire !== 'skip') {
        const lm = fire.match(/\(late: the hub was off at (.+), (\d+) min ago\)$/);
        this.start(s.id, fire, T).then((r) => { if (!lm) return; if (r && r.skipped) this.tellLate(s.name + ' was due at ' + lm[1] + ' while the hub was off — not run late: ' + r.skipped + '.'); else this.tellLate(s.name + ' was due at ' + lm[1] + ' — the hub was off, so it started now, ' + lm[2] + ' min late.'); }).catch(() => {});
      }
    }
  }
  /** A start whose minute was more than 2 minutes ago (the hub was off or restarting): run it late if the sequence allows
   *  it and it's not too late; never open a garage door by itself late — ask on the phone instead. */
  lateOk(s, w, why) {
    const late = Math.round((Date.now() - w.getTime()) / 60e3); if (late <= 2) return why;
    const at = w.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (!s.late || late > s.late) { this.logSkip(s, why, 'the hub was off at ' + at + ' (' + late + ' min ago' + (s.late ? ', more than the ' + s.late + ' min allowed' : ', running late is off for this one') + ')'); this.tellLate(s.name + ' didn’t run at ' + at + ' — the hub was off.'); return 'skip'; }
    if (this.opensSomething(s)) { this.logSkip(s, why, 'the hub was off at ' + at + ' and it opens a garage door — not done late without you'); this.tellLate(s.name + ' was due at ' + at + ' but the hub was off. It opens a garage door, so it wasn’t run late — run it yourself if you still want it.'); return 'skip'; }
    return why + ' (late: the hub was off at ' + at + ', ' + late + ' min ago)';   // the notice is sent once start() says whether it really ran
  }
  opensSomething(s, seen) {
    seen = seen || {}; if (seen[s.id]) return false; seen[s.id] = 1;
    return s.actions.some((a) => (a.a === 'garage' && a.open) || (a.a === 'sequence' && (() => { const o = this.list().find((x) => x.id === a.id); return o && this.opensSomething(o, seen); })()));
  }
  tellLate(text) { console.log('[seq]', text); try { if (this.notifyLate) this.notifyLate(text); } catch (e) { /* no push */ } }
  /** Every minute reached since the last check (catches up if a check ran late or the hub was busy), each only once. */
  dueMinutes(now) {
    const cur = Math.floor(now.getTime() / 60e3); let last = this.lastMin; this.lastMin = cur;
    let back = 15;
    if (last == null) {   // just started: catch up from the last minute checked before the hub stopped (0.7.243), up to 12 h
      const f = this.dataDir && path.join(this.dataDir, 'seq-clock.json');
      try { const c = JSON.parse(fs.readFileSync(f, 'utf8')).min; if (c && c < cur && cur - c <= 720) { last = c; back = 720; } } catch (e) { /* first start */ }
      if (last == null) last = cur - 1;
    }
    if (cur <= last) return [];
    if (this.dataDir) try { fs.writeFileSync(path.join(this.dataDir, 'seq-clock.json'), JSON.stringify({ min: cur })); } catch (e) { /* read-only */ }
    const out = []; for (let m = Math.max(last + 1, cur - back); m <= cur; m++) out.push(new Date(m * 60e3)); return out;
  }
  logSkip(s, why, res) {
    const lg = (this.store.config.seqLog || []).concat([{ t: Date.now(), id: s.id, name: s.name, why, res: 'Skipped — ' + res }]).slice(-200);
    this.store.saveConfig({ seqLog: lg }); this.emit('update');
  }
  onCamera(e) {   // { cam, group }
    this.list().filter((s) => s.on).forEach((s) => {
      if (s.triggers.some((t) => t.t === 'camera' && (!t.cam || t.cam === e.cam) && t.group === e.group)) this.start(s.id, 'camera: ' + e.group).catch(() => {});
    });
  }

  // ---------- running ----------
  async start(id, why, T, force) {
    const s = this.get(id);
    const skip = (r) => { if (why !== 'button') this.logSkip(s, why, r); console.log('[seq]', s.name, 'skipped:', r, '(' + why + ')'); return { skipped: r }; };
    if (this.running.has(id)) return skip('it was still running');
    if (!force && s.lastRun && s.cooldown && Date.now() - s.lastRun < s.cooldown * 60e3 && why !== 'button') return skip('cooling down');
    if (!force && why !== 'button' && !inSeason(s)) return skip('out of season');
    if (!force && !(await this.check(s, T))) return skip('its “only if” wasn’t true');
    console.log('[seq] start', s.name, '(' + why + ')');
    this.running.set(id, Date.now()); this.emit('update');
    const done = [], errors = [], snap = this.snapshot(s), set = {}, steps = [], t00 = Date.now();
    this.lastSet = set;
    try {
      for (const a of s.actions) {
        const t1 = Date.now(), what = this.describe(a);
        try { this.lastSet = set; const r = a.a === 'wait' ? await this.step(a, id) : await Promise.race([this.step(a, id), new Promise((_, no) => setTimeout(() => no(new Error('a step took too long (60 s)')), 60e3))]); if (r) done.push(r); steps.push({ at: t1 - t00, what, ok: true, ms: Date.now() - t1 }); } catch (e) { errors.push(e.message); steps.push({ at: t1 - t00, what, ok: false, ms: Date.now() - t1, err: e.message }); }
      }
    } finally {
      this.running.delete(id);
      if (this.toggles(s) && done.length) this.setActive(id, { t: Date.now(), snap, set });
      const res = errors.length ? errors.length + ' step' + (errors.length > 1 ? 's' : '') + ' failed — ' + errors.join('; ') : 'Done · ' + done.length + ' step' + (done.length === 1 ? '' : 's');
      const want = {}; Object.entries(set).forEach(([did, p]) => { if (p && p.on != null) want[did] = !!p.on; });
      this.verify(id, s.name, want);
      const off = this.offDue(s, t00); if (off && (done.length || errors.length)) { this.setTimer(id, off); steps.push({ at: Date.now() - t00, what: 'Turn-off set for ' + new Date(off.due).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }), ok: true, ms: 0 }); }
      const all = this.list().map((x) => x.id === id ? Object.assign({}, x, { lastRun: Date.now(), lastResult: res }) : x);
      const lg = (this.store.config.seqLog || []).concat([{ t: Date.now(), id, name: s.name, why, res, steps, started: t00 }]).slice(-200);
      this.store.saveConfig({ sequences: all, seqLog: lg }); this.emit('update');
    }
    return { ok: !errors.length, done, errors };
  }
  async step(a, from) {
    const dev = (id) => { const d = this.devices().find((v) => v.id === id); if (!d) throw new Error('A device in this sequence is missing'); return d; };
    switch (a.a) {
      case 'device': { const d = dev(a.id), p = {}; ['on', 'level', 'color', 'kelvin'].forEach((k) => { if (a[k] != null) p[k] = a[k]; }); if (p.level != null && p.on == null) p.on = true;
        if (a.scene && a.on !== false && this.scene) { this.mark(d.id, { on: true }); await this.scene(d.id, a.scene); if (p.level != null) await this.control(d.id, { on: true, level: p.level }); return d.name + ' · ' + (a.scene.name || 'scene'); }
        // 0.7.229: a light that has just been powered (WLED behind a plug that an earlier step turned on) needs ~5–10 s to start —
        // "isn't answering" gets two more tries, 5 and 10 seconds later, before the step counts as failed
        for (let tr = 0; ; tr++) {
          try { await this.control(d.id, p); break; } catch (e) {
            if (tr < 2 && /answer|timed? ?out|timeout|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|offline|unreachable/i.test(e.message || '')) { await new Promise((r) => setTimeout(r, tr ? 10000 : 5000)); continue; }
            throw new Error(d.name + ': ' + e.message + (tr ? ' (tried ' + (tr + 1) + ' times)' : ''));
          }
        }
        this.mark(d.id, p); return d.name; }
      case 'leftoff': {   // turn off exactly what was left on
        const ids = (this.leftCtx && this.leftCtx[from]) || []; if (!ids.length) return 'nothing was left on';
        await Promise.all(ids.map((id) => this.control(id, { on: false }).catch(() => {}))); this.leftCtx[from] = [];
        return 'turned off ' + ids.length + ' left on';
      }
      case 'room': {
        const L = this.devices().filter((d) => d.room === a.id && (a.what === 'all' ? ['light', 'plug', 'fan', 'switch'].includes(d.type) : a.what === 'plugs' ? d.type === 'plug' : d.type === 'light'));
        if (!L.length) throw new Error('That room has nothing to switch');
        const p = { on: a.on }; if (a.level != null) p.level = a.level; if (a.color) p.color = a.color;
        const bad = [];
        await Promise.all(L.map((d) => { const pp = d.type === 'light' ? p : { on: a.on }; this.mark(d.id, pp); return this.control(d.id, pp).catch((e) => bad.push(d.name + ': ' + e.message)); }));
        if (bad.length) throw new Error(bad.join('; '));
        return L.length + ' in a room';
      }
      case 'thermostat': { const d = dev(a.id), p = { target: a.target }; if (a.mode) p.mode = a.mode; await this.control(d.id, p); this.mark(d.id, p); return d.name + ' to ' + a.target + '°'; }
      case 'garage': { const d = dev(a.id); await this.control(d.id, { locked: !a.open }); this.mark(d.id, { locked: !a.open }); return d.name + (a.open ? ' open' : ' closed'); }
      case 'routine': await this.routine(a.id); return 'routine';
      case 'alexa': await this.alexa(a.text); return 'Alexa';
      case 'announce': await this.announce(a.text, a.ids); return 'announcement';
      case 'phone': await this.phone(a.text); return 'phone';
      case 'wait': await new Promise((r) => setTimeout(r, a.min * 60e3)); return null;
      case 'sequence': if (a.id === from) throw new Error('A sequence can’t run itself'); await this.start(a.id, 'from another sequence', null, true); return 'sequence';
    }
    return null;
  }

  // ---------- on / off: a sequence that changed things stays "on" until it's turned off or undone by hand ----------
  mark(id, p) { if (this.lastSet) this.lastSet[id] = Object.assign({}, this.lastSet[id] || {}, p); }
  // Which devices the sequence touches, and how they are now (so turning it off can put them back)
  snapshot(s) {
    const ids = new Set(), devs = this.devices();
    s.actions.forEach((a) => {
      if (/^(device|thermostat|garage)$/.test(a.a)) ids.add(a.id);
      if (a.a === 'room') devs.filter((d) => d.room === a.id && ['light', 'plug', 'fan', 'switch'].includes(d.type)).forEach((d) => ids.add(d.id));
    });
    const out = {};
    ids.forEach((id) => { const d = devs.find((v) => v.id === id); if (!d) return; const o = {};
      ['on', 'level', 'color', 'target', 'mode', 'locked'].forEach((k) => { if (d[k] != null) o[k] = d[k]; }); out[id] = o; });
    return out;
  }
  // A sequence is an on/off switch when turning it off can do something; otherwise it's a one-tap button
  toggles(s) {
    if (s.undo === 'none') return false;
    if (s.undo === 'actions') return !!(s.offActions && s.offActions.length);
    if (s.undo === 'off') return s.actions.some((a) => /^(device|room)$/.test(a.a));
    if (s.undo === 'reverse') return s.actions.some((a) => /^(device|room|thermostat|garage|sequence)$/.test(a.a));
    return s.actions.some((a) => /^(device|room|thermostat|garage)$/.test(a.a));
  }
  // Sequences marked "show as a switch": a device in its room, on while the sequence is on
  switchDevices(all) {
    return this.list().filter((s) => all || s.asSwitch).map((s) => {
      const ids = [];
      s.actions.forEach((a) => { if (/^(device|thermostat|garage)$/.test(a.a) && a.id && !ids.includes(a.id)) ids.push(a.id); });
      return { id: 'seq:' + s.id, name: s.name, type: 'switch', kind: 'sequence', on: this.isActive(s.id), room: s.room || null, online: true, members: ids.slice(0, 6),
        oneTap: !this.toggles(s), event: this.running && this.running.has(s.id) ? 'Running…' : this.isActive(s.id) ? 'On' : 'Off', maker: 'Valu Dash sequence' };
    });
  }
  timers() { return Object.assign({}, this.store.config.seqTimers || {}); }
  setTimer(id, v) { const T = this.timers(); if (v) T[id] = v; else delete T[id]; this.store.saveConfig({ seqTimers: T }); }
  // when a run's turn-off is due: "after N min" from now, or the next time the clock says HH:MM
  offDue(s, t0) {
    const ao = s.autoOff; if (!ao) return null;
    if (ao.k === 'after') return { due: t0 + ao.min * 60e3, why: 'turned off after ' + ao.min + ' min', name: s.name };
    const [H, M] = ao.at.split(':').map(Number), d = new Date(t0); let due = new Date(d.getFullYear(), d.getMonth(), d.getDate(), H, M, 0).getTime();
    if (due <= t0 + 30e3) due += 864e5;
    return { due, why: 'turned off at ' + ao.at, name: s.name };
  }
  active() { return Object.assign({}, this.store.config.seqActive || {}); }
  isActive(id) { return !!this.active()[id]; }
  setActive(id, v) { const A = this.active(); if (v) A[id] = v; else delete A[id]; this.store.saveConfig({ seqActive: A }); this.emit('update'); this.emit('active', id, !!v); }
  async stop(id, why, opt) {
    opt = opt || {};
    const s = this.get(id);
    // one turn-off at a time: a timer, Alexa and the app arriving together must not fight each other
    this.stopping = this.stopping || {};
    const st = this.stopping[id];
    if (st && (st.busy || Date.now() - st.t < 15e3)) { this.logLine(id, s.name, why || 'turned off', 'Skipped — already turned off moments ago (' + st.why + ')'); return { skipped: 'already turning off' }; }
    this.stopping[id] = { busy: true, t: Date.now(), why: why || 'turned off' };
    try { return await this.stopNow(s, id, why, opt); } finally { this.stopping[id] = { busy: false, t: Date.now(), why: why || 'turned off' }; }
  }
  logLine(id, name, why, res, steps) {
    const lg = (this.store.config.seqLog || []).concat([{ t: Date.now(), id, name, why, res, steps: steps && steps.length ? steps : undefined }]).slice(-200);
    this.store.saveConfig({ seqLog: lg }); this.emit('update');
  }
  // send a change and remember what each device should end up as, so it can be checked afterwards
  async send(did, p, want, errors, trace) {
    const d = this.devices().find((v) => v.id === did), name = d ? d.name : did, t1 = Date.now();
    if (p.on != null) want[did] = !!p.on;
    const what = name + (p.on === false ? ' off' : p.on ? ' on' + (p.level != null ? ' ' + p.level + '%' : '') : p.target != null ? ' to ' + p.target + '°' : p.locked ? ' closed' : '');
    try { await this.control(did, p); if (trace) trace.push({ at: t1 - trace.t0, what, ok: true, ms: Date.now() - t1 }); return true; }
    catch (e) { errors.push(name + ': ' + e.message); if (trace) trace.push({ at: t1 - trace.t0, what, ok: false, ms: Date.now() - t1, err: e.message }); return false; }
  }
  // one line in plain words for a step, for the run log
  describe(a) {
    const nm = (id) => ((this.devices().find((v) => v.id === id) || {}).name || 'a missing device');
    const rn = (id) => ((this.rooms ? this.rooms() : []).find((r) => r.id === id) || {}).name || 'a room';
    switch (a.a) {
      case 'device': return nm(a.id) + (a.on === false ? ' off' : a.scene ? ' · ' + (a.scene.name || 'scene') : ' on') + (a.level != null && a.on !== false ? ' ' + a.level + '%' : '') + (a.color ? ' ' + a.color : '');
      case 'room': return rn(a.id) + ' ' + a.what + (a.on ? ' on' : ' off') + (a.level != null ? ' ' + a.level + '%' : '');
      case 'thermostat': return nm(a.id) + ' to ' + a.target + '°' + (a.mode ? ' ' + a.mode : '');
      case 'garage': return nm(a.id) + (a.open ? ' open' : ' close');
      case 'routine': return 'Alexa routine';
      case 'alexa': return 'Tell Alexa: ' + a.text;
      case 'announce': return 'Announce: ' + a.text;
      case 'phone': return 'Phone: ' + a.text;
      case 'wait': return 'Wait ' + a.min + ' min';
      case 'leftoff': return 'Turn off what was left on';
      default: return 'Run another sequence';
    }
  }
  // ~12 s later: anything that didn't end up as asked gets one more try, and the log says which device and why
  verify(id, name, want) {
    const ids = Object.keys(want); if (!ids.length) return;
    // a later start or turn-off of this sequence replaces this check (never re-light what was just turned off)
    this.gen = this.gen || {}; const g = this.gen[id] = (this.gen[id] || 0) + 1, cur = () => this.gen[id] === g;
    const look = () => { const devs = new Map(this.devices().map((d) => [d.id, d])); return ids.filter((did) => { const d = devs.get(did); return d && (d.online === false || !!d.on !== want[did]); }); };   // offline counts as not done: it gets the later tries
    setTimeout(async () => {
      if (!cur()) return; const bad = look();
      // 0.7.222: an "off" is sent once more whatever the light reports — a cloud light (Govee) can say off while still on
      // (the Permanent Lights stayed on all night after a turn-off that "worked"). Repeating an off is harmless.
      const again = ids.filter((did) => want[did] === false && !bad.includes(did));
      for (const did of again) { if (!cur()) return; try { await this.control(did, { on: false }); } catch (e) { /* the check below reports it */ } }
      if (!bad.length) return;
      const nm = (did) => ((this.devices().find((v) => v.id === did) || {}).name || did);
      const errs = [];
      for (const did of bad) { if (!cur()) return; try { await this.control(did, { on: want[did] }); } catch (e) { errs.push(nm(did) + ': ' + e.message); } }
      setTimeout(() => {
        if (!cur()) return; const still = look();
        const fixed = bad.filter((x) => !still.includes(x)).map(nm), left = still.map(nm);
        const res = (fixed.length ? 'Needed a second try: ' + fixed.join(', ') + '. ' : '') + (left.length ? 'Still ' + (want[still[0]] ? 'off' : 'on') + ' after a retry: ' + left.join(', ') + (errs.length ? ' — ' + errs.join('; ') : ' (the device didn’t report a change)') : '');
        console.log('[seq] check', name, '·', res); this.logLine(id, name, 'checked afterwards', res.trim());
        // 0.7.161: still not right — try again in 2 and 10 minutes (a light that was offline or a slow cloud often
        // recovers), and say in the log whether it came right or is still failing, with the reason.
        if (still.length) { const w2 = {}; still.forEach((x) => { w2[x] = want[x]; }); this.later(id, name, w2, cur, [2 * 60e3, 10 * 60e3]); }
      }, 12e3);
    }, 12e3);
  }
  later(id, name, want, cur, waits) {
    if (!waits.length) return;
    setTimeout(async () => {
      if (!cur()) return;
      const devs = new Map(this.devices().map((d) => [d.id, d])), nm = (did) => ((devs.get(did) || {}).name || did);
      const bad = Object.keys(want).filter((did) => { const d = devs.get(did); return !d || !!d.on !== want[did]; }); if (!bad.length) { this.logLine(id, name, 'checked again', 'All right now.'); return; }
      const errs = {}; for (const did of bad) { try { await this.control(did, { on: want[did] }); } catch (e) { errs[did] = e.message; } }
      setTimeout(() => {
        if (!cur()) return;
        const devs2 = new Map(this.devices().map((d) => [d.id, d])), still = bad.filter((did) => { const d = devs2.get(did); return !d || !!d.on !== want[did]; });
        const fixed = bad.filter((x) => !still.includes(x)), mins = Math.round(waits[0] / 60e3);
        const res = (fixed.length ? 'Worked on a later try (' + mins + ' min): ' + fixed.map(nm).join(', ') + '. ' : '') +
          (still.length ? (waits.length > 1 ? 'Still not right — trying again later: ' : 'Gave up — still not right: ') + still.map((x) => nm(x) + (errs[x] ? ' (' + errs[x] + ')' : '')).join(', ') : '');
        console.log('[seq] later', name, '·', res); this.logLine(id, name, 'tried again', res.trim());
        if (still.length) { const w2 = {}; still.forEach((x) => { w2[x] = want[x]; }); this.later(id, name, w2, cur, waits.slice(1)); }
      }, 12e3);
    }, waits[0]);
  }
  async stopNow(s, id, why, opt) {
    const A = this.active()[id] || null, want = {}, trace = []; trace.t0 = Date.now();
    this.setTimer(id, null);
    this.gen = this.gen || {}; this.gen[id] = (this.gen[id] || 0) + 1;   // cancels the start's check
    // Turning off always works, even if Valu Dash thinks it's already off (a step failed, or something was changed by hand):
    // without the "before" picture, "Put things back" becomes "Reverse everything".
    let mode = s.undo || 'restore';
    if (!A) { if (mode === 'none') return { skipped: 'it’s a one-tap button' }; if (mode === 'restore') mode = 'reverse'; }
    // "turn off at 11 PM" means off — "put things back" could switch a light back on if it was on before the sequence ran
    if (opt.timed && mode === 'restore') mode = 'reverse';
    if (A) this.setActive(id, null);
    const done = [], errors = [];
    if (mode === 'actions' && s.offActions && s.offActions.length) {
      for (const a of s.offActions) { try { this.lastSet = null; const r = await this.step(a, id); if (r) done.push(r); } catch (e) { errors.push(e.message); } }
    } else if (mode === 'reverse') {
      // undo every step, last first: on → off, off → on, opened garage → closed, thermostat → how it was, sequences it ran → off.
      // Never unlocks or opens anything (a closed garage stays closed).
      const devs = this.devices();
      for (const a of s.actions.slice().reverse()) {
        try {
          if (a.a === 'device') { const d = devs.find((v) => v.id === a.id); if (!d || ['lock', 'camera', 'sensor', 'thermostat'].includes(d.type)) continue;
            // 0.7.222: turning a sequence off never switches anything ON. A step that turned something off is left alone
            // (reversing it lit Basement LED 2 every night at 11 PM).
            if (a.on === false) continue;
            if (await this.send(d.id, { on: false }, want, errors, trace)) done.push(d.id); }
          else if (a.a === 'room' && a.on === false) continue;   // a room turned off by the sequence stays off
          else if (a.a === 'room') { const L = devs.filter((d) => d.room === a.id && (a.what === 'all' ? ['light', 'plug', 'fan', 'switch'].includes(d.type) : a.what === 'plugs' ? d.type === 'plug' : d.type === 'light'));
            await Promise.all(L.map((d) => this.send(d.id, { on: false }, want, errors, trace))); done.push(a.id); }
          else if (a.a === 'garage') { if (a.open) { await this.control(a.id, { locked: true }); done.push(a.id); } }
          else if (a.a === 'thermostat') { const o = ((A && A.snap) || {})[a.id]; if (o && o.target != null) { const p = { target: o.target }; if (o.mode) p.mode = o.mode; await this.control(a.id, p); done.push(a.id); } }
          else if (a.a === 'sequence' && a.id !== id && this.isActive(a.id)) { await this.stop(a.id, 'reversed with ' + s.name); done.push(a.id); }
        } catch (e) { errors.push(e.message); }
      }
    } else if (mode === 'off') {
      // turn off everything the sequence turned on (lights, plugs, speakers…)
      const devs = this.devices();
      const snapIds = A && A.snap ? Object.keys(A.snap) : s.actions.filter((x) => x.a === 'device' && x.on !== false).map((x) => x.id);
      for (const did of snapIds) {
        const d = devs.find((v) => v.id === did); if (!d || ['thermostat', 'lock', 'camera', 'sensor'].includes(d.type)) continue;
        if (await this.send(did, { on: false }, want, errors, trace)) done.push(did);
      }
    } else {
      // put each device back the way it was before the sequence ran
      for (const [did, o] of Object.entries((A && A.snap) || {})) {
        const p = {};
        if (o.locked != null) p.locked = o.locked;
        if (o.target != null) { p.target = o.target; if (o.mode) p.mode = o.mode; }
        if (o.on != null) { p.on = o.on; if (o.on && o.level != null) p.level = o.level; if (o.on && o.color) p.color = o.color; }
        if (!Object.keys(p).length) continue;
        if (await this.send(did, p, want, errors, trace)) done.push(did);
      }
    }
    const res = 'Turned off · ' + (errors.length ? errors.length + ' failed — ' + errors.join('; ') : done.length + ' done') + (A ? '' : ' (it already looked off — turned off anyway)');
    this.logLine(id, s.name, why || 'turned off', res, trace.map((x) => x));
    this.verify(id, s.name, want);
    return { ok: !errors.length, done, errors };
  }
  // Someone changed those devices by hand (wall switch, Alexa, the app): once none of them still look
  // the way the sequence left them, the sequence shows as off — without changing anything.
  watchActive() {
    const A = this.active(), ids = Object.keys(A); if (!ids.length) return;
    const devs = new Map(this.devices().map((d) => [d.id, d]));
    ids.forEach((id) => {
      const a = A[id]; if (!a || Date.now() - a.t < 20e3) return;
      if (!this.list().some((x) => x.id === id)) return this.setActive(id, null);
      const set = Object.entries(a.set || {}); if (!set.length) return;
      const still = set.some(([did, p]) => { const d = devs.get(did); if (!d) return false;
        if (p.locked != null) return d.locked === p.locked;
        if (p.target != null) return Math.abs((d.target || 0) - p.target) < 1;
        if (p.on != null) return !!d.on === !!p.on;
        return true; });
      if (!still) { this.setActive(id, null); const lg = (this.store.config.seqLog || []).concat([{ t: Date.now(), id, name: (this.list().find((x) => x.id === id) || {}).name, why: 'changed by hand', res: 'Now off' }]).slice(-200); this.store.saveConfig({ seqLog: lg }); }
    });
  }

  // ---------- health check: what will happen next, what went wrong lately, and why (0.7.114) ----------
  async audit() {
    const now = Date.now(), wk = now - 7 * 864e5, devs = new Map(this.devices().map((d) => [d.id, d]));
    const log = (this.store.config.seqLog || []).filter((x) => x.t >= wk);
    let W = null; try { W = await this.weather(); } catch (e) { /* */ }
    const fmt = (t) => new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const out = this.list().map((s) => {
      const issues = [], good = [], L = log.filter((x) => x.id === s.id);
      const since = Math.max(wk, s.edited || s.created || Math.min.apply(null, (this.store.config.seqLog || []).filter((x) => x.id === s.id).map((x) => x.t).concat([now])));   // only judge days since it was made or last changed
      if (!s.on) issues.push({ lvl: 'info', msg: 'Paused — it won’t start by itself.' });
      if (!inSeason(s)) issues.push({ lvl: 'info', msg: 'Out of season right now (' + s.sFrom + ' to ' + s.sTo + ').' });
      // steps that point at something missing or offline
      s.actions.concat(s.offActions || []).forEach((a) => { if (!/^(device|thermostat|garage)$/.test(a.a)) return; const d = devs.get(a.id);
        if (!d) issues.push({ lvl: 'bad', msg: 'A step uses a device that’s gone (renamed, removed or its platform disconnected) — edit the step.' });
        else if (d.online === false) issues.push({ lvl: 'warn', msg: d.name + ' is offline right now, so its step will fail.' }); });
      // when it should start by itself, and whether it did
      const next = [];
      s.triggers.forEach((t) => {
        if (t.t === 'time') {
          next.push('every ' + (t.days.length && t.days.length < 7 ? t.days.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(' ') : 'day') + ' at ' + t.at);
          for (let i = 1; i <= 7; i++) { const d = new Date(now - i * 864e5), [H, M] = t.at.split(':').map(Number), due = new Date(d.getFullYear(), d.getMonth(), d.getDate(), H, M).getTime();
            if (due < since || due > now || (t.days.length && !t.days.includes(d.getDay()))) continue;
            const hit = L.find((x) => Math.abs(x.t - due) < 10 * 60e3);
            if (!hit) issues.push({ lvl: 'bad', msg: 'Didn’t start at ' + t.at + ' on ' + fmt(due).split(',').slice(0, 2).join(',') + ' (nothing in the log — the hub may have been off).' });
            else if (/^Skipped/.test(hit.res)) issues.push({ lvl: 'warn', msg: fmt(due) + ': ' + hit.res }); }
        }
        if (t.t === 'sun') {
          const iso = W && W.daily && W.daily[t.which] && W.daily[t.which][0];
          next.push(t.which + (t.offset ? (t.offset > 0 ? ' +' : ' ') + t.offset + ' min' : '') + (iso ? ' (today ' + new Date(new Date(iso).getTime() + t.offset * 60e3).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) + ')' : ' — no weather, so no ' + t.which + ' time: set your location in Settings'));
          const runs = L.filter((x) => x.why === t.which); const days = new Set(runs.map((x) => new Date(x.t).toDateString()));
          const want = Math.min(7, Math.floor((now - since) / 864e5)); if (want >= 2 && days.size < want - 1) issues.push({ lvl: days.size < want / 2 ? 'bad' : 'warn', msg: 'Started at ' + t.which + ' on ' + days.size + ' of the last ' + want + ' days.' });
        }
        if (t.t === 'every') next.push('every ' + t.minutes + ' min');
        if (t.t === 'temp') next.push('when it’s ' + { '<=': 'at or below', '>=': 'at or above', '<': 'below', '>': 'above', '=': 'exactly' }[t.op] + ' ' + t.value + '° ' + t.where);
        if (t.t === 'device') next.push('when ' + ((devs.get(t.id) || {}).name || 'a missing device') + ' turns ' + t.state);
        if (t.t === 'camera') next.push('when a camera sees a ' + t.group);
        if (t.t === 'lefton') next.push('when something is left on ' + t.minutes + ' min');
      });
      // turning off by itself
      if (s.autoOff) {
        const tm = this.timers()[s.id];
        next.push('turns off ' + (s.autoOff.k === 'time' ? 'at ' + s.autoOff.at : s.autoOff.min + ' min after it starts') + (tm ? ' — next: ' + fmt(tm.due) : ''));
        const starts = L.filter((x) => /^Done|step/.test(x.res) && !/^turned off|checked/.test(x.why));
        starts.forEach((st) => { const off = L.find((x) => x.t > st.t && /^Turned off/.test(x.res)); if (!off && now - st.t > 864e5) issues.push({ lvl: 'bad', msg: 'Started ' + fmt(st.t) + ' but never turned off by itself.' }); });
        if (s.undo === 'none') issues.push({ lvl: 'bad', msg: '“When it turns off” is set to do nothing, so the timed turn-off can’t switch anything off.' });
      } else if (this.toggles(s) && s.triggers.some((t) => /^(time|sun)$/.test(t.t))) issues.push({ lvl: 'info', msg: 'Starts by itself but has no turn-off time — it stays on until someone turns it off.' });
      // who else is switching it
      const outside = {}; L.forEach((x) => { const m = /(?:turned (?:on|off) by|^Matter|voice or app)/.test(x.why) ? x.why : null; if (m) outside[m] = (outside[m] || 0) + 1; });
      Object.keys(outside).forEach((k) => { if (/off/.test(k)) issues.push({ lvl: 'warn', msg: 'Turned off from outside Valu Dash ' + outside[k] + '× this week (' + k + '). If you didn’t do it, check Alexa Hunches (Alexa app → Settings → Hunches), Alexa routines and groups that include this switch.' }); });
      // devices that fail or need second tries
      const fails = {}; L.forEach((x) => { (x.steps || []).filter((st) => !st.ok).forEach((st) => { const k = 'Failed: ' + st.what + (st.err ? ' (' + st.err.replace(/^[^:]+: /, '') + ')' : ''); fails[k] = (fails[k] || 0) + 1; }); const m = /Needed a second try: ([^.]+)/.exec(x.res || ''); if (m) m[1].split(', ').forEach((n) => { fails[n + ' (needed a second try)'] = (fails[n + ' (needed a second try)'] || 0) + 1; }); const st = /Still (?:on|off) after a retry: ([^—(]+)/.exec(x.res || ''); if (st) st[1].split(', ').forEach((n) => { fails[n.trim() + ' (didn’t change even after a retry)'] = (fails[n.trim() + ' (didn’t change even after a retry)'] || 0) + 1; }); });
      Object.keys(fails).forEach((k) => issues.push({ lvl: 'warn', msg: k + ' — ' + fails[k] + '× this week' }));
      // other sequences fighting over the same devices
      const mine = new Set(s.actions.filter((a) => a.a === 'device').map((a) => a.id));
      this.list().filter((o) => o.id !== s.id && o.on).forEach((o) => { const both = o.actions.filter((a) => a.a === 'device' && mine.has(a.id)).map((a) => (devs.get(a.id) || {}).name).filter(Boolean); if (both.length) issues.push({ lvl: 'info', msg: '“' + o.name + '” also switches ' + both.slice(0, 3).join(', ') + ' — the last one to run wins.' }); });
      if (s.cooldown && s.triggers.some((t) => t.t === 'every' && t.minutes < s.cooldown)) issues.push({ lvl: 'warn', msg: 'Waits ' + s.cooldown + ' min between runs, longer than its “every” — some runs are skipped.' });
      const runs = L.filter((x) => /^Done/.test(x.res)).length, offs = L.filter((x) => /^Turned off/.test(x.res)).length;
      good.push(runs + ' run' + (runs === 1 ? '' : 's') + ' and ' + offs + ' turn-off' + (offs === 1 ? '' : 's') + ' this week');
      return { id: s.id, name: s.name, on: s.on, active: this.isActive(s.id), running: this.running.has(s.id), next, issues, good };
    });
    return { at: now, sequences: out };
  }

  // ---------- "describe it" with the local AI ----------
  async build(text) {
    text = String(text || '').trim().slice(0, 600); if (!text) throw new Error('Describe what it should do first');
    const devs = this.devices().filter((d) => d.type !== 'camera').map((d) => ({ id: d.id, name: d.name, type: d.type + (d.kind === 'garage' ? ':garage' : '') }));
    const model = this.llm && await this.llm.model();
    if (!model) return this.guess(text, devs);
    const prompt = 'Turn the description into a home automation "sequence" as JSON: {"name":"short name","match":"all"|"any","triggers":[...],"conditions":[...],"actions":[...]}.\n' +
      'Triggers: {"t":"manual"} | {"t":"time","at":"HH:MM","days":[0-6 Sunday=0, empty=every day]} | {"t":"sun","which":"sunrise"|"sunset","offset":minutes} | {"t":"temp","where":"inside"|"outside"|"both"|"either","op":"<="|">=","value":degreesF} | {"t":"device","id":"<id>","state":"on"|"off"|"open"|"closed"|"locked"|"unlocked"} | {"t":"camera","group":"person"|"vehicle"|"package"|"doorbell"} | {"t":"every","minutes":N}\n' +
      'Conditions: {"c":"temp","where":...,"op":...,"value":N} | {"c":"device","id":"<id>","state":...} | {"c":"time","from":"HH:MM","to":"HH:MM"} | {"c":"days","days":[...]}\n' +
      'Actions (in order): {"a":"device","id":"<id>","on":true|false,"level":1-100,"color":"#RRGGBB"} | {"a":"room","id":"<room id>","what":"lights"|"plugs"|"all","on":true|false,"level":1-100} | {"a":"thermostat","id":"<thermostat id>","target":N,"mode":"heat"|"cool"|"auto"|"off"} | {"a":"garage","id":"<id>","open":true|false} | {"a":"routine","id":"<alexa routine id>"} | {"a":"alexa","text":"<command for Alexa>"} | {"a":"announce","text":"..."} | {"a":"wait","min":N} | {"a":"phone","text":"..."}\n' +
      'Rules: "70 degrees" with no direction for heating means at or below (<=). "heat to 72" = thermostat target 72 mode heat. Use only these ids. If something is not in the lists, use an "alexa" action with the words.\n' +
      'Devices: ' + JSON.stringify(devs) + '\nRooms: ' + JSON.stringify((this.rooms ? this.rooms() : []).map((r) => ({ id: r.id, name: r.name }))) + '\nAlexa routines: ' + JSON.stringify(this.routines().map((r) => ({ id: r.id, name: r.name }))) + '\nDescription: ' + JSON.stringify(text) + '\nJSON:';
    try {
      const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, format: 'json', options: { temperature: 0.1, num_predict: 900 } }), signal: AbortSignal.timeout(120000) });
      const j = await r.json(); if (j.error) throw new Error(j.error);
      const o = this.clean(JSON.parse(String(j.response || '{}')));
      delete o.id; if (!o.triggers.length) o.triggers = [{ t: 'manual' }];
      return { seq: o, by: 'ai' };
    } catch (e) { const g = this.guess(text, devs); g.note = 'The AI didn’t answer (' + e.message + '), so this is a best guess.'; return g; }
  }
  // Without the AI: the common shapes ("if it's 70 inside, set the heat to 72", "at 7am turn on the kitchen lights").
  guess(text, devs) {
    const t = text.toLowerCase(), seq = { name: text.slice(0, 40), match: 'all', triggers: [], conditions: [], actions: [] };
    const where = /\bboth\b|inside and outside|outside and inside/.test(t) ? 'both' : /\beither\b|inside or outside|outside or inside/.test(t) ? 'either' : /outside|outdoor/.test(t) ? 'outside' : 'inside';
    const deg = /(\d{2,3})\s*(?:°|degrees?|deg)/.exec(t);
    if (deg) seq.triggers.push({ t: 'temp', where, op: /above|over|hotter|warmer|at least|more than/.test(t.slice(0, deg.index + 30)) ? '>=' : '<=', value: +deg[1] });
    const at = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/.exec(t);
    if (at) { let h = +at[1]; if (at[3] === 'pm' && h < 12) h += 12; if (at[3] === 'am' && h === 12) h = 0; seq.triggers.push({ t: 'time', at: pad(h) + ':' + (at[2] || '00'), days: [] }); }
    if (/sunset/.test(t)) seq.triggers.push({ t: 'sun', which: 'sunset', offset: 0 });
    if (/sunrise/.test(t)) seq.triggers.push({ t: 'sun', which: 'sunrise', offset: 0 });
    const heat = /(heat|thermostat|temperature)[^.]*?\bto\s+(\d{2})/.exec(t);
    if (heat) { const th = devs.find((d) => d.type === 'thermostat'); if (th) seq.actions.push({ a: 'thermostat', id: th.id, target: +heat[2], mode: /cool|a\/?c\b/.test(t) ? 'cool' : 'heat' }); }
    devs.filter((d) => d.type !== 'thermostat' && d.name.length > 2 && t.includes(d.name.toLowerCase())).forEach((d) => {
      if (/garage/.test(d.type)) seq.actions.push({ a: 'garage', id: d.id, open: /\bopen\b/.test(t) });
      else seq.actions.push({ a: 'device', id: d.id, on: !/turn off|switch off|\boff\b/.test(t) });
    });
    if (!seq.actions.length) seq.actions.push({ a: 'alexa', text: text });
    const tt = seq.triggers.find((x) => x.t === 'temp'), th = seq.actions.find((x) => x.a === 'thermostat');
    seq.name = th ? (th.mode === 'cool' ? 'Cool' : 'Heat') + ' to ' + th.target + '°' + (tt ? ' when ' + tt.value + '° ' + ({ both: 'inside & out', either: 'inside or out' }[tt.where] || tt.where) : '')
      : text.replace(/^(if|when)\s+/i, '').split(/\s+/).slice(0, 6).join(' ').replace(/^./, (c) => c.toUpperCase());
    if (!seq.triggers.length) seq.triggers.push({ t: 'manual' });
    const o = this.clean(seq); delete o.id;
    return { seq: o, by: 'guess', note: 'The local AI isn’t set up, so this is a best guess — check it before saving.' };
  }
}
module.exports = Sequences;

function md(v) { const m = /(\d{2})-(\d{2})$/.exec(String(v || '')); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31 ? m[1] + '-' + m[2] : ''; }
function inSeason(s) {
  if (!s || !s.sFrom || !s.sTo) return true;
  const d = new Date(), now = String(d.getMonth() + 101).slice(1) + '-' + String(d.getDate() + 100).slice(1);
  return s.sFrom <= s.sTo ? now >= s.sFrom && now <= s.sTo : now >= s.sFrom || now <= s.sTo;   // wraps the new year (Dec 1 – Jan 6)
}
