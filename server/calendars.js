// Calendars: Google, Microsoft (Outlook/365) and Apple (iCloud) by their private iCal (.ics) address.
// No sign-in needed — each service gives you a secret "subscribe" link. Refreshed every 10 minutes.
const DAY = 864e5;
const ymd = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

function unfold(t) { return String(t).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, ''); }
function unesc(v) { return String(v || '').replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim(); }

// Wall-clock time in a named zone → real time
function zoned(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo, d, h, mi, s);
  if (!tz) return new Date(y, mo, d, h, mi, s).getTime();
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const off = (t) => { const p = {}; f.formatToParts(new Date(t)).forEach((x) => { p[x.type] = +x.value; }); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - t; };
    let t = guess - off(guess); t = guess - off(t); return t;
  } catch (e) { return new Date(y, mo, d, h, mi, s).getTime(); }
}
// Microsoft writes Windows zone names; map the common US ones
const WINTZ = { 'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver', 'Pacific Standard Time': 'America/Los_Angeles', 'US Mountain Standard Time': 'America/Phoenix', 'Alaskan Standard Time': 'America/Anchorage', 'Hawaiian Standard Time': 'Pacific/Honolulu', 'GMT Standard Time': 'Europe/London', 'UTC': 'UTC' };

function parseDate(line) {
  const i = line.indexOf(':'), params = line.slice(0, i), v = line.slice(i + 1).trim();
  const tzm = /TZID=("?)([^;:"]+)\1/.exec(params); let tz = tzm ? tzm[2] : null; if (tz && WINTZ[tz]) tz = WINTZ[tz];
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/.exec(v); if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  if (!m[4]) return { t: new Date(y, mo, d).getTime(), allDay: true };
  const h = +m[4], mi = +m[5], s = +(m[6] || 0);
  return { t: m[7] ? Date.UTC(y, mo, d, h, mi, s) : zoned(y, mo, d, h, mi, s, tz), allDay: false };
}

function parse(text) {
  const out = [], lines = unfold(text).split('\n');
  let ev = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line === 'BEGIN:VEVENT') { ev = { ex: [] }; continue; }
    if (line === 'END:VEVENT') { if (ev && ev.start) out.push(ev); ev = null; continue; }
    if (!ev) continue;
    const key = line.split(/[;:]/)[0].toUpperCase(), val = line.slice(line.indexOf(':') + 1);
    if (key === 'DTSTART') { const p = parseDate(line); if (p) { ev.start = p.t; ev.allDay = p.allDay; } }
    else if (key === 'DTEND') { const p = parseDate(line); if (p) ev.end = p.t; }
    else if (key === 'SUMMARY') ev.title = unesc(val);
    else if (key === 'LOCATION') ev.where = unesc(val);
    else if (key === 'RRULE') ev.rrule = val;
    else if (key === 'EXDATE') val.split(',').forEach((x) => { const p = parseDate('X:' + x); if (p) ev.ex.push(p.t); });
    else if (key === 'RECURRENCE-ID') ev.recId = (parseDate(line) || {}).t;
    else if (key === 'UID') ev.uid = val;
    else if (key === 'STATUS' && /CANCELLED/i.test(val)) ev.cancelled = true;
  }
  return out;
}

const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
// Expand repeating events into the window [from, to)
function expand(evs, from, to) {
  const res = [], moved = {};
  evs.forEach((e) => { if (e.recId && e.uid) moved[e.uid + '@' + e.recId] = true; });
  for (const e of evs) {
    if (e.cancelled) continue;
    const len = (e.end || e.start + (e.allDay ? DAY : 36e5)) - e.start;
    const add = (t) => { if (t + len > from && t < to && !e.ex.some((x) => Math.abs(x - t) < 6e4) && !(e.uid && !e.recId && moved[e.uid + '@' + t])) res.push({ title: e.title || '(No title)', where: e.where || '', start: t, end: t + len, allDay: !!e.allDay, day: e.allDay ? ymd(t) : undefined, days: e.allDay ? Math.max(1, Math.round(len / DAY)) : undefined }); };
    if (!e.rrule || e.recId) { add(e.start); continue; }
    const R = {}; e.rrule.split(';').forEach((p) => { const [k, v] = p.split('='); R[k] = v; });
    const iv = Math.max(1, +R.INTERVAL || 1), until = R.UNTIL ? (parseDate('X:' + R.UNTIL) || {}).t : Infinity, count = R.COUNT ? +R.COUNT : Infinity;
    const s0 = new Date(e.start), byday = R.BYDAY ? R.BYDAY.split(',').map((x) => DAYS[x.slice(-2)]).filter((x) => x != null) : null;
    let n = 0;
    const step = (i) => { const d = new Date(s0); if (R.FREQ === 'DAILY') d.setDate(d.getDate() + i * iv); else if (R.FREQ === 'WEEKLY') d.setDate(d.getDate() + i * 7 * iv); else if (R.FREQ === 'MONTHLY') d.setMonth(d.getMonth() + i * iv); else if (R.FREQ === 'YEARLY') d.setFullYear(d.getFullYear() + i * iv); else return null; return d; };
    for (let i = 0; i < 2000; i++) {
      const base = step(i); if (!base) { add(e.start); break; }
      if (base.getTime() > to || base.getTime() > until) break;
      let ts = [base.getTime()];
      if (R.FREQ === 'WEEKLY' && byday) { const wk = new Date(base); wk.setDate(wk.getDate() - wk.getDay()); ts = byday.map((dw) => { const d = new Date(wk); d.setDate(d.getDate() + dw); return d.getTime(); }).filter((t) => t >= e.start).sort((a, b) => a - b); }
      for (const t of ts) { if (t > until || n >= count) break; n++; add(t); }
      if (n >= count) break;
    }
  }
  return res.sort((a, b) => a.start - b.start);
}

class Calendars {
  constructor(store) { this.store = store; this.cache = {}; }
  list() { return (this.store.config.calendars || []).slice(); }
  save(l) { this.store.saveConfig({ calendars: l }); }
  start(onChange) { this.onChange = onChange; clearInterval(this.t); this.refresh(); this.t = setInterval(() => this.refresh(), 10 * 6e4); }
  static clean(url) { let u = String(url || '').trim().replace(/^webcals?:\/\//i, 'https://'); if (!/^https?:\/\//i.test(u)) throw new Error('Paste the calendar’s iCal (.ics) address — it starts with https:// or webcal://'); return u; }
  static guess(url) { return /google\.com/i.test(url) ? 'google' : /outlook|office365|live\.com|office\.com/i.test(url) ? 'microsoft' : /icloud\.com/i.test(url) ? 'apple' : 'other'; }
  async fetchOne(c) {
    const r = await fetch(c.url, { headers: { 'User-Agent': 'Mozilla/5.0 (Valu Dash)', Accept: 'text/calendar,*/*' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status === 404 ? 'That calendar address was not found — copy it again' : 'The calendar answered ' + r.status);
    const t = await r.text(); if (!/BEGIN:VCALENDAR/.test(t)) throw new Error('That address is not a calendar (.ics) link');
    return parse(t);
  }
  async refresh() {
    const from = Date.now() - 120 * DAY, to = Date.now() + 400 * DAY;
    await Promise.all(this.list().map(async (c) => {
      try { const evs = await this.fetchOne(c); this.cache[c.id] = { at: Date.now(), events: expand(evs, from, to), error: null }; }
      catch (e) { this.cache[c.id] = Object.assign(this.cache[c.id] || { events: [] }, { error: e.message, at: Date.now() }); }
    }));
    if (this.onChange) this.onChange();
  }
  async add(b, user, admin) {
    const url = Calendars.clean(b.url), src = Calendars.guess(url);
    if (this.list().some((c) => c.url === url)) throw new Error('That calendar is already added');
    const c = { id: 'cal' + Date.now().toString(36), name: String(b.name || '').trim().slice(0, 40) || { google: 'Google Calendar', microsoft: 'Outlook Calendar', apple: 'iCloud Calendar' }[src] || 'Calendar', url, source: src, color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : ['#5B9BFF', '#34C759', '#FF9F0A', '#AF52DE', '#FF375F', '#30B0C7'][this.list().length % 6], owner: user || '', shared: !!admin };   // each person adds their own; an admin's are shared with the house, anyone else's stay theirs
    const evs = await this.fetchOne(c);   // check it works before saving
    this.save(this.list().concat(c));
    this.cache[c.id] = { at: Date.now(), events: expand(evs, Date.now() - 120 * DAY, Date.now() + 400 * DAY), error: null };
    return { ok: true, id: c.id, count: this.cache[c.id].events.length };
  }
  mine(c, user, admin) { return admin || !c.owner || c.owner === user; }
  remove(id, user, admin) { const c = this.list().find((x) => x.id === id); if (c && !this.mine(c, user, admin)) throw new Error('That calendar belongs to ' + c.owner); this.save(this.list().filter((x) => x.id !== id)); delete this.cache[id]; return { ok: true }; }
  update(b, user, admin) { const l = this.list(), c = l.find((x) => x.id === b.id); if (!c) throw new Error('No such calendar'); if (!this.mine(c, user, admin)) throw new Error('That calendar belongs to ' + c.owner); if (b.shared != null && admin) c.shared = !!b.shared; if (b.name) c.name = String(b.name).slice(0, 40); if (/^#[0-9a-f]{6}$/i.test(b.color || '')) c.color = b.color; if (b.hidden != null) c.hidden = !!b.hidden; this.save(l); return { ok: true }; }
  // any stretch of time, for the full calendar page (month / week / day / agenda)
  range(from, to) {
    const events = [];
    this.list().forEach((c) => { ((this.cache[c.id] || {}).events || []).forEach((e) => { if (e.end > from && e.start < to) events.push(Object.assign({ cal: c.id, color: c.color }, e)); }); });
    return events;
  }
  // what the screens get: calendars without their secret links, plus the coming events
  view(days) {
    const to = Date.now() + (days || 30) * DAY, from = new Date(); from.setHours(0, 0, 0, 0);
    const cals = this.list().map((c) => ({ id: c.id, name: c.name, color: c.color, source: c.source, hidden: !!c.hidden, owner: c.owner || '', shared: c.owner ? c.shared !== false && !!c.shared : true, error: (this.cache[c.id] || {}).error || null, at: (this.cache[c.id] || {}).at || null }));
    const events = [];
    this.list().forEach((c) => { if (c.hidden) return; ((this.cache[c.id] || {}).events || []).forEach((e) => { if (e.end > from.getTime() && e.start < to) events.push(Object.assign({ cal: c.id, color: c.color }, e)); }); });
    if (this.extra) { try { const x = this.extra(); x.calendars.forEach((c) => cals.push(c)); x.events.forEach((e) => { if (e.end > from.getTime() && e.start < to) events.push(e); }); } catch (e) { /* google not ready */ } }
    events.sort((a, b) => a.start - b.start || (b.allDay - a.allDay));
    return { calendars: cals, events: events.slice(0, 400) };
  }
}
Calendars.parse = parse; Calendars.expand = expand;
module.exports = Calendars;
