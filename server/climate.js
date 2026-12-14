'use strict';
// Long-term heating / cooling history, kept for years in a small file: per thermostat per day, the minutes it
// was calling for heat or cooling, the average inside and outside temperature, and every time someone changed
// the set temperature (with what it was outside at that moment).
// Alexa doesn't say when the furnace is actually running, so "heating" is estimated: the thermostat is in Heat
// (or Auto) and the room is below the set temperature. Same idea for cooling.
const fs = require('fs');
const path = require('path');
const ymd = (t) => { const d = new Date(t || Date.now()); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

class Climate {
  constructor(dataDir, getDevices, getOutside) {
    this.file = path.join(dataDir, 'climate.json'); this.getDevices = getDevices; this.getOutside = getOutside; this.out = null;
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = {}; }
    this.db.days = this.db.days || {}; this.db.sets = this.db.sets || []; this.db.last = this.db.last || {};
  }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.db)); } catch (e) { /* disk full */ } }
  start() { clearInterval(this.t); this.refreshOut(); this.t = setInterval(() => this.sample(), 60e3); this.t2 = setInterval(() => this.refreshOut(), 15 * 60e3); }
  refreshOut() { Promise.resolve().then(() => this.getOutside()).then((v) => { if (typeof v === 'number' && isFinite(v)) this.out = Math.round(v); }, () => {}); }
  sample() {
    let devs; try { devs = this.getDevices(); } catch (e) { return; }
    const k = ymd(), D = this.db.days[k] = this.db.days[k] || {};
    devs.filter((d) => d.type === 'thermostat').forEach((d) => {
      const r = D[d.id] = D[d.id] || { n: d.name, heat: 0, cool: 0, inS: 0, inN: 0, outS: 0, outN: 0 }; r.n = d.name;
      const mode = String(d.mode || '').toLowerCase(), t = d.temp;
      if (t != null) {
        r.inS += t; r.inN++;
        const heatTo = mode === 'auto' && d.low != null ? d.low : d.target, coolTo = mode === 'auto' && d.high != null ? d.high : d.target;
        if ((mode === 'heat' || mode === 'auto') && heatTo != null && t < heatTo) r.heat++;
        else if ((mode === 'cool' || mode === 'auto') && coolTo != null && t > coolTo) r.cool++;
      }
      if (this.out != null) { r.outS += this.out; r.outN++; }
      const was = this.db.last[d.id];
      if (d.target != null && mode && mode !== 'off' && was && (was.target !== d.target || was.mode !== mode)) {
        this.db.sets.push({ t: Date.now(), id: d.id, target: d.target, mode, out: this.out }); if (this.db.sets.length > 3000) this.db.sets.splice(0, this.db.sets.length - 3000);
      }
      if (d.target != null) this.db.last[d.id] = { target: d.target, mode };
    });
    if (new Date().getMinutes() % 5 === 0) this.save();
  }
  report(id) {
    const months = {}, today = new Date(), dom = today.getDate();
    Object.keys(this.db.days).sort().forEach((k) => { const r = this.db.days[k][id]; if (!r) return;
      const m = months[k.slice(0, 7)] = months[k.slice(0, 7)] || { ym: k.slice(0, 7), heat: 0, cool: 0, inS: 0, inN: 0, outS: 0, outN: 0, days: 0, heatToDate: 0, coolToDate: 0 };
      m.heat += r.heat; m.cool += r.cool; m.inS += r.inS; m.inN += r.inN; m.outS += r.outS; m.outN += r.outN; m.days++;
      if (+k.slice(8) <= dom) { m.heatToDate += r.heat; m.coolToDate += r.cool; } });
    const fix = (m) => ({ ym: m.ym, days: m.days, heatH: +(m.heat / 60).toFixed(1), coolH: +(m.cool / 60).toFixed(1), heatToDateH: +(m.heatToDate / 60).toFixed(1), coolToDateH: +(m.coolToDate / 60).toFixed(1),
      avgIn: m.inN ? Math.round(m.inS / m.inN) : null, avgOut: m.outN ? Math.round(m.outS / m.outN) : null });
    const list = Object.values(months).map(fix).slice(-36);
    const ym = ymd().slice(0, 7), ly = (today.getFullYear() - 1) + ym.slice(4);
    const sets = this.db.sets.filter((s) => s.id === id && s.out != null);
    let like = null;
    if (this.out != null) { const near = sets.filter((s) => Math.abs(s.out - this.out) <= 3 && Date.now() - s.t > 6 * 3600e3); like = near[near.length - 1] || null; }
    return { months: list, thisMonth: list.find((m) => m.ym === ym) || null, lastYear: list.find((m) => m.ym === ly) || null, outside: this.out, like, since: Object.keys(this.db.days).sort()[0] || null, sets: sets.length };
  }
}
module.exports = Climate;
