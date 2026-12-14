// Google Calendar, signed in once: lists every calendar on the account, reads them and lets you add,
// change and delete events. Uses the owner's own Google Cloud "Desktop app" OAuth client (free).
// Sign-in finishes on a http://localhost page that won't load; you paste that address back in.
const REDIRECT = 'http://localhost';
const SCOPE = 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/tasks';   // Tasks: shopping-list sync
const API = 'https://www.googleapis.com/calendar/v3';
const DAY = 864e5;
const ymd = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

class GCal {
  constructor(store) { this.store = store; this.cache = {}; this.list = []; }
  cfg() { return this.store.config.google || {}; }
  save(p) { this.store.saveConfig({ google: Object.assign({}, this.cfg(), p) }); }
  status() { const c = this.cfg(); return { hasClient: !!(c.clientId && c.clientSecret), connected: !!c.refresh, email: c.email || '', calendars: this.list.map((x) => ({ id: x.id, name: x.summary, color: x.backgroundColor, primary: !!x.primary, write: /owner|writer/.test(x.accessRole), on: (c.picked || []).indexOf(x.id) >= 0 })), error: this.error || null }; }
  setClient(b) {
    const id = String(b.clientId || '').trim(), sec = String(b.clientSecret || '').trim();
    if (!/\.apps\.googleusercontent\.com$/.test(id)) throw new Error('The Client ID ends with .apps.googleusercontent.com — copy it again');
    if (sec.length < 10) throw new Error('Paste the Client secret too');
    this.save({ clientId: id, clientSecret: sec }); return this.authUrl();
  }
  // back: the hub's own https address (…/api/gcal/callback) — sign-in then finishes by itself. Without one, the old paste-back way.
  authUrl(back) {
    const c = this.cfg(); if (!c.clientId) throw new Error('Add your Google Client ID first');
    const redir = /^https:\/\/[^/]+\/api\/gcal\/callback$/.test(back || '') ? back : REDIRECT, state = require('crypto').randomBytes(12).toString('hex');
    this.save({ redir, state });
    const q = new URLSearchParams({ client_id: c.clientId, redirect_uri: redir, state, response_type: 'code', scope: SCOPE + ' openid email', access_type: 'offline', prompt: 'consent' });
    return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q, auto: redir !== REDIRECT, redirect: redir };
  }
  async token(body) {
    const c = this.cfg();
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(Object.assign({ client_id: c.clientId, client_secret: c.clientSecret }, body)), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error === 'invalid_grant' ? 'Google said that sign-in has expired — sign in again' : 'Google: ' + (j.error_description || j.error || r.status));
    return j;
  }
  async finish(pasted) {
    const s = String(pasted || '').trim(); let code = s;
    const m = /[?&]code=([^&#\s]+)/.exec(s); if (m) code = decodeURIComponent(m[1]);
    if (!code || code.length < 10) throw new Error('Paste the whole address from the page Google sent you to (it starts with http://localhost)');
    const j = await this.token({ code, grant_type: 'authorization_code', redirect_uri: this.cfg().redir || REDIRECT });
    if (!j.refresh_token) throw new Error('Google didn’t give a lasting sign-in — remove Valu Dash at myaccount.google.com/permissions and try again');
    let email = ''; try { email = JSON.parse(Buffer.from(String(j.id_token || '').split('.')[1], 'base64url').toString()).email || ''; } catch (e) { /* no email, fine */ }
    this.access = j.access_token; this.exp = Date.now() + (j.expires_in - 60) * 1000;
    this.save({ refresh: j.refresh_token, email });
    await this.loadList();
    if (!(this.cfg().picked || []).length) this.save({ picked: this.list.filter((x) => x.selected || x.primary).map((x) => x.id) });
    await this.refresh(); return this.status();
  }
  disconnect() { this.save({ refresh: null, email: '', picked: [] }); this.access = null; this.list = []; this.cache = {}; return { ok: true }; }
  async at() {
    if (this.access && Date.now() < this.exp) return this.access;
    const c = this.cfg(); if (!c.refresh) throw new Error('Google Calendar isn’t connected');
    const j = await this.token({ refresh_token: c.refresh, grant_type: 'refresh_token' });
    this.access = j.access_token; this.exp = Date.now() + (j.expires_in - 60) * 1000; return this.access;
  }
  async api(method, path, body) {
    const r = await fetch(API + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + await this.at() }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Google Calendar: ' + ((j.error && j.error.message) || r.status));
    return j;
  }
  // ---------- Google Tasks (for linked shopping lists) ----------
  async tasks(method, path, body) {
    const r = await fetch('https://tasks.googleapis.com/tasks/v1' + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + await this.at() }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (r.status === 403 && /scope|insufficient/i.test(JSON.stringify(j))) throw new Error('Sign in to Google again (Settings → Calendars) to let Valu Dash use Google Tasks');
    if (!r.ok) throw new Error('Google Tasks: ' + ((j.error && j.error.message) || r.status));
    return j;
  }
  async taskLists() { return ((await this.tasks('GET', '/users/@me/lists?maxResults=100')).items || []).map((l) => ({ id: l.id, name: l.title })); }
  async taskItems(list) {
    const out = []; let page = '';
    do { const j = await this.tasks('GET', '/lists/' + encodeURIComponent(list) + '/tasks?maxResults=100&showCompleted=true&showHidden=true' + (page ? '&pageToken=' + page : '')); (j.items || []).forEach((t) => { if (!t.deleted && t.title) out.push({ id: t.id, text: t.title, done: t.status === 'completed' }); }); page = j.nextPageToken || ''; } while (page);
    return out;
  }
  async taskAdd(list, text, done) { const j = await this.tasks('POST', '/lists/' + encodeURIComponent(list) + '/tasks', { title: text, status: done ? 'completed' : 'needsAction' }); return j.id; }
  async taskSet(list, id, p) { const b = {}; if (p.text != null) b.title = p.text; if (p.done != null) { b.status = p.done ? 'completed' : 'needsAction'; if (!p.done) b.completed = null; } await this.tasks('PATCH', '/lists/' + encodeURIComponent(list) + '/tasks/' + encodeURIComponent(id), b); }
  async taskDel(list, id) { await this.tasks('DELETE', '/lists/' + encodeURIComponent(list) + '/tasks/' + encodeURIComponent(id)); }
  async loadList() { const j = await this.api('GET', '/users/me/calendarList?maxResults=250'); this.list = j.items || []; return this.list; }
  pick(ids) { const ok = this.list.map((x) => x.id); this.save({ picked: (ids || []).filter((x) => ok.indexOf(x) >= 0) }); return this.refresh().then(() => this.status()); }
  conv(e, cal) {
    const allDay = !!(e.start && e.start.date), s = allDay ? Date.parse(e.start.date + 'T00:00:00') : Date.parse(e.start.dateTime), en = allDay ? Date.parse(e.end.date + 'T00:00:00') : Date.parse(e.end.dateTime);
    return { id: e.id, title: e.summary || '(No title)', where: e.location || '', note: e.description || '', start: s, end: en, allDay, day: allDay ? ymd(s) : undefined, days: allDay ? Math.max(1, Math.round((en - s) / DAY)) : undefined, editable: /owner|writer/.test(cal.accessRole) };
  }
  async refresh() {
    if (!this.cfg().refresh) return;
    try {
      if (!this.list.length) await this.loadList();
      const from = new Date(Date.now() - DAY).toISOString(), to = new Date(Date.now() + 45 * DAY).toISOString(), picked = this.cfg().picked || [];
      await Promise.all(this.list.filter((c) => picked.indexOf(c.id) >= 0).map(async (c) => {
        try { const j = await this.api('GET', '/calendars/' + encodeURIComponent(c.id) + '/events?singleEvents=true&orderBy=startTime&maxResults=500&timeMin=' + from + '&timeMax=' + to); this.cache[c.id] = { at: Date.now(), events: (j.items || []).filter((e) => e.status !== 'cancelled').map((e) => this.conv(e, c)), error: null }; }
        catch (e) { this.cache[c.id] = Object.assign(this.cache[c.id] || { events: [] }, { error: e.message, at: Date.now() }); }
      }));
      this.error = null;
    } catch (e) { this.error = e.message; }
  }
  async range(from, to) {
    if (!this.cfg().refresh) return [];
    if (!this.list.length) await this.loadList();
    const picked = this.cfg().picked || [], out = [], key = from + '-' + to;
    this.rcache = this.rcache || new Map();
    const hit = this.rcache.get(key); if (hit && Date.now() - hit.at < 90e3) return hit.events;
    await Promise.all(this.list.filter((c) => picked.indexOf(c.id) >= 0).map(async (c) => {
      try {
        const j = await this.api('GET', '/calendars/' + encodeURIComponent(c.id) + '/events?singleEvents=true&orderBy=startTime&maxResults=2500&timeMin=' + new Date(from).toISOString() + '&timeMax=' + new Date(to).toISOString());
        (j.items || []).filter((e) => e.status !== 'cancelled' && e.start).forEach((e) => out.push(Object.assign({ cal: 'g:' + c.id, color: c.backgroundColor || '#5B9BFF' }, this.conv(e, c))));
      } catch (e) { /* that calendar failed; show the rest */ }
    }));
    if (this.rcache.size > 30) this.rcache.clear();
    this.rcache.set(key, { at: Date.now(), events: out });
    return out;
  }
  dropRange() { if (this.rcache) this.rcache.clear(); }
  // calendars + events in the same shape the iCal links use, so Home, Glance and the Dashboard show them
  view() {
    const picked = this.cfg().picked || [];
    const cals = this.list.filter((c) => picked.indexOf(c.id) >= 0).map((c) => ({ id: 'g:' + c.id, name: c.summaryOverride || c.summary, color: c.backgroundColor || '#5B9BFF', source: 'google', live: true, write: /owner|writer/.test(c.accessRole), error: (this.cache[c.id] || {}).error || null, at: (this.cache[c.id] || {}).at || null }));
    const events = [];
    cals.forEach((c) => ((this.cache[c.id.slice(2)] || {}).events || []).forEach((e) => events.push(Object.assign({ cal: c.id, color: c.color }, e))));
    return { calendars: cals, events };
  }
  body(b) {
    const ev = { summary: String(b.title || '').slice(0, 200) || 'New event', location: b.where ? String(b.where).slice(0, 200) : undefined, description: b.note ? String(b.note).slice(0, 4000) : undefined };
    if (b.allDay) { ev.start = { date: String(b.day) }; ev.end = { date: ymd(Date.parse(b.day + 'T12:00:00') + Math.max(1, +b.days || 1) * DAY) }; }
    else { const s = +b.start, e = +b.end || s + 3600e3; if (!s) throw new Error('Pick a start time'); if (e <= s) throw new Error('The end has to be after the start'); ev.start = { dateTime: new Date(s).toISOString() }; ev.end = { dateTime: new Date(e).toISOString() }; }
    return ev;
  }
  calId(id) { const c = String(id || '').replace(/^g:/, ''); if (!this.list.some((x) => x.id === c)) throw new Error('That calendar isn’t connected'); return encodeURIComponent(c); }
  async create(b) { this.dropRange(); await this.api('POST', '/calendars/' + this.calId(b.cal) + '/events', this.body(b)); await this.refresh(); return { ok: true }; }
  async update(b) { this.dropRange(); await this.api('PATCH', '/calendars/' + this.calId(b.cal) + '/events/' + encodeURIComponent(b.id), this.body(b)); await this.refresh(); return { ok: true }; }
  async remove(b) { this.dropRange(); await this.api('DELETE', '/calendars/' + this.calId(b.cal) + '/events/' + encodeURIComponent(b.id)); await this.refresh(); return { ok: true }; }
}
module.exports = GCal;
