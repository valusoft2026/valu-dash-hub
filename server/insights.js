// Home insights: how long things are on, estimated power use, patterns → suggestions, Valu Dash's own schedules,
// and an optional local AI (Ollama on this server) that writes a plain-English report.
const fs = require('fs');
const path = require('path');

// Rough watts when on, used only when a device doesn't report its own power.
const WATTS = { light: 9, string: 12, plug: 0, fan: 45, tv: 90, echo: 3, heater: 1200, purifier: 30, humidifier: 30, coffee: 900, kettle: 1500 };
const day = (t) => { const d = new Date(t || Date.now()); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

class Insights {
  constructor(store, dataDir, getDevices, control, say) {
    this.store = store; this.file = path.join(dataDir, 'stats.json'); this.getDevices = getDevices; this.control = control; this.say = say;
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = { days: {}, last: {} }; }
    this.pullState = null;
  }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.db)); } catch (e) { /* disk full */ } }
  start() {
    clearInterval(this.t1); clearInterval(this.t2);
    this.t1 = setInterval(() => this.sample(), 60e3);
    this.t2 = setInterval(() => this.runSchedules(), 20e3);
  }
  // Once a minute: add a minute of "on" time to everything that's on, and note when things switch.
  sample() {
    let devs; try { devs = this.getDevices(); } catch (e) { return; }
    const k = day(), D = this.db.days[k] = this.db.days[k] || { dev: {}, temps: [] }, hr = new Date().getHours();
    devs.forEach((d) => {
      if (!['light', 'plug', 'tv', 'echo', 'thermostat'].includes(d.type)) return;
      const on = d.type === 'tv' || d.type === 'echo' ? !!d.playing : !!d.on, r = D.dev[d.id] = D.dev[d.id] || { n: d.name, t: d.type, k: d.kind || d.look || '', min: 0, ons: 0, offs: 0, onH: {}, offH: {}, wh: 0, night: 0 };
      r.n = d.name;
      if (on) { r.min++; const w = d.watts != null ? d.watts : (WATTS[r.k] || WATTS[d.type] || 0) * (d.type === 'light' && d.level != null ? Math.max(.15, d.level / 100) : 1); r.wh += w / 60; if (hr >= 1 && hr < 5) r.night++; }
      const was = this.db.last[d.id];
      if (was !== undefined && was !== on) { if (on) { r.ons++; r.onH[hr] = (r.onH[hr] || 0) + 1; } else { r.offs++; r.offH[hr] = (r.offH[hr] || 0) + 1; } }
      this.db.last[d.id] = on;
      if (d.type === 'thermostat' && d.temp != null && new Date().getMinutes() % 15 === 0) D.temps.push([Date.now(), d.temp, d.target, !!d.heating]);
    });
    const keys = Object.keys(this.db.days).sort(); while (keys.length > 60) delete this.db.days[keys.shift()];
    if (new Date().getMinutes() % 5 === 0) this.save();
  }
  // A summary of the last N days.
  report(days) {
    days = Math.max(1, Math.min(60, +days || 7));
    const keys = Object.keys(this.db.days).sort().slice(-days), per = {}, rate = +((this.store.config.insights || {}).rate || 0.14);
    keys.forEach((k) => Object.entries(this.db.days[k].dev).forEach(([id, r]) => {
      const p = per[id] = per[id] || { id, name: r.n, type: r.t, kind: r.k, min: 0, ons: 0, wh: 0, night: 0, onH: {}, offH: {} };
      p.min += r.min; p.ons += r.ons; p.wh += r.wh; p.night += r.night;
      Object.entries(r.onH).forEach(([h, c]) => { p.onH[h] = (p.onH[h] || 0) + c; }); Object.entries(r.offH).forEach(([h, c]) => { p.offH[h] = (p.offH[h] || 0) + c; });
    }));
    const list = Object.values(per).map((p) => Object.assign(p, { hoursPerDay: +(p.min / 60 / Math.max(1, keys.length)).toFixed(1), kwh: +(p.wh / 1000).toFixed(2) })).sort((a, b) => b.min - a.min);
    const kwh = list.reduce((a, p) => a + p.kwh, 0), temps = keys.flatMap((k) => this.db.days[k].temps || []);
    const heatMin = temps.filter((t) => t[3]).length * 15;
    const daily = keys.map((k) => ({ day: k, kwh: +(Object.values(this.db.days[k].dev).reduce((a, r) => a + (r.wh || 0), 0) / 1000).toFixed(2) }));
    return { daily, days: keys.length, from: keys[0] || day(), to: keys[keys.length - 1] || day(), devices: list, kwh: +kwh.toFixed(2), cost: +(kwh * rate).toFixed(2), rate,
      thermostat: temps.length ? { avg: +(temps.reduce((a, t) => a + t[1], 0) / temps.length).toFixed(1), heatHours: +(heatMin / 60).toFixed(1) } : null, suggestions: this.suggest(list, keys.length) };
  }
  // Patterns → ideas for schedules, each ready to create with one tap.
  suggest(list, nDays) {
    const out = [], hh = (h) => String(h).padStart(2, '0') + ':00', top = (o) => { const e = Object.entries(o).sort((a, b) => b[1] - a[1])[0]; return e && e[1] >= Math.max(3, nDays * 0.4) ? +e[0] : null; };
    list.forEach((p) => {
      if (p.type !== 'light' && p.type !== 'plug') return;
      if (p.night >= 60 * Math.max(1, nDays * 0.4)) out.push({ kind: 'night', text: p.name + ' is often left on overnight (about ' + Math.round(p.night / 60 / Math.max(1, nDays)) + ' h a night between 1 and 5 am).', schedule: { name: p.name + ' off at night', time: '23:30', days: [0, 1, 2, 3, 4, 5, 6], actions: [{ id: p.id, patch: { on: false } }] } });
      const on = top(p.onH), off = top(p.offH);
      if (on != null) out.push({ kind: 'habit', text: 'You usually turn on ' + p.name + ' around ' + hh(on) + '.', schedule: { name: p.name + ' on at ' + hh(on), time: hh(on), days: [0, 1, 2, 3, 4, 5, 6], actions: [{ id: p.id, patch: { on: true } }] } });
      if (off != null) out.push({ kind: 'habit', text: 'You usually turn off ' + p.name + ' around ' + hh(off) + '.', schedule: { name: p.name + ' off at ' + hh(off), time: hh(off), days: [0, 1, 2, 3, 4, 5, 6], actions: [{ id: p.id, patch: { on: false } }] } });
      if (p.kwh > 3 * nDays && p.type === 'plug') out.push({ kind: 'power', text: p.name + ' used about ' + p.kwh + ' kWh — worth checking what’s plugged in.' });
    });
    const lights = list.filter((p) => p.type === 'light');
    if (lights.length > 3) out.push({ kind: 'idea', text: 'A “Good night” schedule could switch off every light at once.', schedule: { name: 'Good night — all lights off', time: '23:45', days: [0, 1, 2, 3, 4, 5, 6], actions: lights.map((p) => ({ id: p.id, patch: { on: false } })) } });
    return out.slice(0, 12);
  }
  // ---------- Valu Dash schedules (run by the hub, separate from Alexa routines) ----------
  schedules() { return (this.store.config.schedules || []).slice(); }
  saveSchedule(s) {
    const list = this.schedules(), id = s.id || ('sc' + Date.now().toString(36));
    const clean = { id, name: String(s.name || 'Schedule').slice(0, 60), time: /^\d{2}:\d{2}$/.test(s.time) ? s.time : '22:00', days: (Array.isArray(s.days) ? s.days : [0, 1, 2, 3, 4, 5, 6]).map(Number).filter((d) => d >= 0 && d < 7), enabled: s.enabled !== false,
      actions: (Array.isArray(s.actions) ? s.actions : []).slice(0, 40).map((a) => ({ id: String(a.id), patch: a.patch && typeof a.patch === 'object' ? { on: a.patch.on, level: a.patch.level } : { on: false } })), say: s.say ? String(s.say).slice(0, 200) : '' };
    const i = list.findIndex((x) => x.id === id); if (i >= 0) list[i] = clean; else list.push(clean);
    this.store.saveConfig({ schedules: list }); return clean;
  }
  removeSchedule(id) { this.store.saveConfig({ schedules: this.schedules().filter((x) => x.id !== id) }); }
  runSchedules() {
    const now = new Date(), hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'), stamp = day() + ' ' + hm;
    this.ran = this.ran || {};
    this.schedules().forEach((s) => {
      if (!s.enabled || s.time !== hm || !s.days.includes(now.getDay()) || this.ran[s.id] === stamp) return;
      this.ran[s.id] = stamp; console.log('[schedule]', s.name);
      s.actions.forEach((a) => { const p = {}; if (a.patch.on != null) p.on = !!a.patch.on; if (a.patch.level != null) p.level = +a.patch.level; this.control(a.id, p).catch((e) => console.log('[schedule]', s.name, a.id, e.message)); });
      if (s.say && this.say) this.say(s.say).catch(() => {});
    });
  }
  // ---------- local AI (Ollama) ----------
  llmUrl() { return ((this.store.config.insights || {}).ollama || 'http://127.0.0.1:11434').replace(/\/$/, ''); }
  async llm() {
    try { const r = await fetch(this.llmUrl() + '/api/tags', { signal: AbortSignal.timeout(3000) }); const j = await r.json(); return { installed: true, models: (j.models || []).map((m) => ({ name: m.name, size: m.size })), pulling: this.pullState }; }
    catch (e) { return { installed: false, models: [], pulling: this.pullState }; }
  }
  async pull(model) {
    if (this.pullState && !this.pullState.done) return this.pullState;
    this.pullState = { model, status: 'starting', pct: 0, done: false };
    (async () => {
      try {
        const r = await fetch(this.llmUrl() + '/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: model, stream: true }) });
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
        for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const j = JSON.parse(line); this.pullState.status = j.status || this.pullState.status; if (j.total) this.pullState.pct = Math.round((j.completed || 0) / j.total * 100); if (j.error) throw new Error(j.error); } catch (e) { if (/error/i.test(e.message)) throw e; } } }
        this.pullState = { model, status: 'ready', pct: 100, done: true };
        this.store.saveConfig({ insights: Object.assign({}, this.store.config.insights || {}, { model }) });
      } catch (e) { this.pullState = { model, status: 'failed: ' + e.message, pct: 0, done: true }; }
    })();
    return this.pullState;
  }
  // Pick a model that actually answers. Some builds of a model loop on one token ("????" or
  // "token repeat limit reached"); test each installed model once with a tiny prompt and remember
  // the result for an hour, preferring the one chosen in Settings.
  // 0.7.165: never make an answer wait for the model check. A model already known good is used at once (re-checked in the
  // background when the check is over an hour old); with none known yet the caller waits at most 3 s and gets the plain answer.
  async goodModel() {
    this.mh = this.mh || {};
    const known = Object.keys(this.mh).filter((n) => this.mh[n].ok).sort((a, b) => this.mh[b].at - this.mh[a].at)[0];
    const fresh = known && Date.now() - this.mh[known].at < 3600e3;
    if (fresh) return known;
    if (!this.mcheck) this.mcheck = this.goodModelCheck().catch(() => null).finally(() => { this.mcheck = null; });
    if (known) return known;
    return Promise.race([this.mcheck, new Promise((ok) => setTimeout(() => ok(null), 3000))]);
  }
  async goodModelCheck() {
    const st = await this.llm(); if (!st.installed || !st.models.length) return null;
    const want = (this.store.config.insights || {}).model, names = st.models.map((m) => m.name);
    const order = (want && names.includes(want) ? [want] : []).concat(names.filter((n) => n !== want && !/embed/i.test(n)));
    this.mh = this.mh || {};
    for (const n of order) {
      const h = this.mh[n];
      if (h && Date.now() - h.at < (h.ok ? 3600e3 : 24 * 3600e3)) { if (h.ok) return n; continue; }   // a model that broke stays skipped for a day
      let ok = false;
      try {
        const r = await fetch(this.llmUrl() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: n, prompt: 'In two short sentences, tell me whether to bring an umbrella today and why. Be a little sarcastic.', stream: false, keep_alive: '30m', options: { num_predict: 60 } }), signal: AbortSignal.timeout(60000) });
        const j = await r.json(); const t = String(j.response || '');
        ok = !j.error && (t.match(/[a-z]/gi) || []).length >= 20 && !/(.)\1{5,}/.test(t.replace(/\s/g, ''));   // a real sentence, not one character repeated
        if (!ok) console.log('[ai] model ' + n + ' is not answering properly (' + (j.error || t.slice(0, 40)) + ') — trying the next one');
      } catch (e) { console.log('[ai] model ' + n + ' check failed: ' + e.message); }
      this.mh[n] = { ok, at: Date.now() };
      if (ok) return n;
    }
    return null;
  }
  markBad(n) { if (n) { this.mh = this.mh || {}; this.mh[n] = { ok: false, at: Date.now() }; } }
  async aiReport(rep, routines) {
    const st = await this.llm(); if (!st.installed || !st.models.length) throw new Error('Install the AI first (Insights → AI)');
    const model = await this.goodModel(); if (!model) throw new Error('None of the installed AI models is answering properly');
    const brief = { days: rep.days, estimatedKWh: rep.kwh, estimatedCost: rep.cost, thermostat: rep.thermostat, mostUsed: rep.devices.slice(0, 15).map((p) => ({ name: p.name, type: p.type, hoursPerDay: p.hoursPerDay, kwh: p.kwh, nightMinutes: p.night, usualOnHours: p.onH, usualOffHours: p.offH })), existingAlexaRoutines: (routines || []).slice(0, 30).map((r) => r.name), existingSchedules: this.schedules().map((s) => s.name + ' at ' + s.time) };
    const prompt = 'You are the helpful assistant inside a home dashboard. Using this JSON about the last ' + rep.days + ' days of a family home, write a short, friendly report in plain English for a non-technical homeowner: 1) a 2-3 sentence summary, 2) "Worth knowing" — up to 4 bullet points (power use, things left on, thermostat), 3) "Routine ideas" — up to 4 bullets, each saying exactly what to automate and when, and how to stop or undo it. Power numbers are estimates. Do not invent devices that are not listed. Use short bullets.\n\n' + JSON.stringify(brief);
    const r = await fetch(this.llmUrl() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, options: { temperature: 0.3, num_predict: 700 } }), signal: AbortSignal.timeout(180000) });
    const j = await r.json(); if (j.error) throw new Error(j.error);
    return { model, text: String(j.response || '').trim() };
  }
}
module.exports = Insights;
