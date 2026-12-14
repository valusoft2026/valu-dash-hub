'use strict';
// Shopping lists that stay the same everywhere: one Valu Dash list linked to an Alexa list, a Google Tasks list and an
// Apple Reminders list. Add, tick or delete in any of them and the others follow.
// How: Valu Dash keeps the master copy and remembers, for each item, its id in each app and how it looked there last
// time. A difference means that app changed it → the change is applied to the master and sent to the others.
// Deleted items are remembered (for 30 days) so they never come back from an app that still had them.
const crypto = require('crypto');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/s\b/g, '');
const now = () => Date.now();

class ListSync {
  // opts: { store, alexa: { items(listId), add(listId, text), set(listId, id, {text, done}), del(listId, id) }, google: { lists(), items(listId), add, set, del, ready() } }
  constructor(opts) { Object.assign(this, opts); this.busy = false; this.log = []; setInterval(() => this.syncAll().catch(() => {}), 30e3); }
  get cfg() { return this.store.config.listSync || { groups: [] }; }
  save(p) { this.store.saveConfig({ listSync: Object.assign({}, this.cfg, p) }); }
  groups() { return (this.cfg.groups || []).slice(); }
  setGroup(g) {
    const clean = { id: /^[a-z0-9]{6,20}$/.test(g.id || '') ? g.id : crypto.randomBytes(5).toString('hex'), name: String(g.name || 'Shopping').slice(0, 40),
      alexa: g.alexa ? String(g.alexa) : '', google: g.google ? String(g.google) : '', apple: g.apple ? String(g.apple).slice(0, 120) : '', on: g.on !== false };
    const old = this.groups().find((x) => x.id === clean.id);
    clean.items = old ? old.items || [] : [];
    // a different list in an app → forget the old links for that app
    ['alexa', 'google', 'apple'].forEach((p) => { if (old && old[p] !== clean[p]) clean.items.forEach((it) => { if (it.l) delete it.l[p]; }); });
    this.save({ groups: this.groups().filter((x) => x.id !== clean.id).concat([clean]) });
    this.syncGroup(clean.id).catch((e) => this.note(clean, 'error', e.message));
    return clean;
  }
  removeGroup(id) { this.save({ groups: this.groups().filter((x) => x.id !== id) }); }
  put(g) { this.save({ groups: this.groups().map((x) => (x.id === g.id ? g : x)) }); }
  note(g, p, msg) { this.log.unshift({ t: now(), group: g.name, p, msg }); this.log = this.log.slice(0, 50); }
  info() {
    return { groups: this.groups().map((g) => ({ id: g.id, name: g.name, alexa: g.alexa, google: g.google, apple: g.apple, on: g.on, last: g.last || {}, errors: g.errors || {},
      items: (g.items || []).filter((i) => !i.del).map((i) => ({ k: i.k, text: i.text, done: i.done, in: Object.keys(i.l || {}) })) })), log: this.log.slice(0, 20) };
  }

  // ---------- one app's view → master ----------
  // snap: [{ id, text, done }] as the app has them now
  absorb(g, p, snap) {
    const items = g.items || (g.items = []), byId = new Map(snap.map((x) => [String(x.id), x])), seen = new Set();
    let changed = 0;
    items.forEach((it) => {
      const L = it.l && it.l[p]; if (!L) return;
      const x = byId.get(String(L.id));
      if (!x) { if (!it.del) { it.del = now(); it.t = now(); changed++; } return; }        // deleted in that app
      seen.add(String(L.id));
      if (it.del) return;
      if (x.text !== L.text || !!x.done !== !!L.done) {                                   // changed in that app
        if (x.text !== L.text) it.text = x.text;
        if (!!x.done !== !!L.done) it.done = !!x.done;
        it.t = now(); L.text = x.text; L.done = !!x.done; changed++;
      }
    });
    snap.forEach((x) => {
      if (seen.has(String(x.id))) return;
      // same item already in the master (added in another app, or was there before linking) → just link it
      const m = items.find((it) => !it.del && !(it.l && it.l[p]) && norm(it.text) === norm(x.text));
      if (m) { m.l = m.l || {}; m.l[p] = { id: String(x.id), text: x.text, done: !!x.done }; if (!!x.done !== !!m.done && !m.t0) m.done = !!x.done; return; }
      const gone = items.find((it) => it.del && norm(it.text) === norm(x.text) && now() - it.del < 120e3);
      if (gone) { gone.l = gone.l || {}; gone.l[p] = { id: String(x.id), text: x.text, done: !!x.done }; return; }   // just deleted elsewhere — it'll be removed here too
      items.push({ k: crypto.randomBytes(5).toString('hex'), text: x.text, done: !!x.done, t: now(), l: { [p]: { id: String(x.id), text: x.text, done: !!x.done } } });
      changed++;
    });
    return changed;
  }
  // ---------- master → what that app needs to do ----------
  plan(g, p) {
    const ops = { add: [], set: [], del: [] };
    (g.items || []).forEach((it) => {
      const L = it.l && it.l[p];
      if (it.del) { if (L) ops.del.push({ k: it.k, id: L.id }); return; }
      if (!L) ops.add.push({ k: it.k, text: it.text, done: !!it.done });
      else if (L.text !== it.text || !!L.done !== !!it.done) ops.set.push({ k: it.k, id: L.id, text: it.text, done: !!it.done });
    });
    return ops;
  }
  applied(g, p, res) {
    // res: { add: [{ k, id }], set: [k], del: [k] } — what the app actually did
    const items = g.items || [];
    (res.add || []).forEach((a) => { const it = items.find((x) => x.k === a.k); if (it && a.id) { it.l = it.l || {}; it.l[p] = { id: String(a.id), text: it.text, done: !!it.done }; } });
    (res.set || []).forEach((k) => { const it = items.find((x) => x.k === k); if (it && it.l && it.l[p]) { it.l[p].text = it.text; it.l[p].done = !!it.done; } });
    (res.del || []).forEach((k) => { const it = items.find((x) => x.k === k); if (it && it.l) delete it.l[p]; });
    // tombstones: keep 30 days, then forget
    g.items = items.filter((it) => !it.del || now() - it.del < 30 * 864e5);
  }

  // ---------- server-side apps: Alexa and Google ----------
  async syncServerApp(g, p) {
    const A = this[p]; if (!A || !g[p] || (A.ready && !A.ready())) return;
    const snap = await A.items(g[p]);
    this.absorb(g, p, snap);
  }
  async pushServerApp(g, p) {
    const A = this[p]; if (!A || !g[p] || (A.ready && !A.ready())) return;
    const ops = this.plan(g, p), res = { add: [], set: [], del: [] };
    for (const a of ops.add) { try { const id = await A.add(g[p], a.text, a.done); res.add.push({ k: a.k, id }); } catch (e) { this.note(g, p, e.message); } }
    for (const s of ops.set) { try { await A.set(g[p], s.id, { text: s.text, done: s.done }); res.set.push(s.k); } catch (e) { this.note(g, p, e.message); } }
    for (const d of ops.del) { try { await A.del(g[p], d.id); } catch (e) { /* already gone */ } res.del.push(d.k); }
    // Alexa doesn't tell us the new item's id: read it back and link by text
    if (res.add.some((x) => !x.id)) { const snap = await A.items(g[p]).catch(() => []); res.add.forEach((x) => { if (x.id) return; const it = (g.items || []).find((i) => i.k === x.k); const m = it && snap.find((s) => norm(s.text) === norm(it.text) && !(g.items || []).some((o) => o.l && o.l[p] && o.l[p].id === String(s.id))); if (m) x.id = m.id; }); }
    this.applied(g, p, res);
  }
  async syncGroup(id) {
    const g = this.groups().find((x) => x.id === id); if (!g || !g.on) return;
    g.last = g.last || {}; g.errors = g.errors || {};
    for (const p of ['alexa', 'google']) { try { await this.syncServerApp(g, p); g.errors[p] = ''; } catch (e) { g.errors[p] = e.message; } }
    for (const p of ['alexa', 'google']) { try { await this.pushServerApp(g, p); if (g[p]) g.last[p] = now(); } catch (e) { g.errors[p] = e.message; } }
    this.put(g);
  }
  async syncAll() {
    if (this.busy) return; this.busy = true;
    try { for (const g of this.groups()) await this.syncGroup(g.id); } finally { this.busy = false; }
  }
  // Something was added in Valu Dash itself (or by voice): straight into the master, then out to every app
  async add(groupId, text) {
    const g = this.groups().find((x) => x.id === groupId) || this.groups()[0]; if (!g) throw new Error('Link a list first');
    text = String(text || '').trim().slice(0, 200); if (!text) throw new Error('Type something to add');
    if (!(g.items || []).some((it) => !it.del && !it.done && norm(it.text) === norm(text))) (g.items = g.items || []).push({ k: crypto.randomBytes(5).toString('hex'), text, done: false, t: now(), l: {} });
    this.put(g); await this.syncGroup(g.id); return this.info();
  }

  // ---------- the iPhone app does Apple Reminders (Apple has no server access) ----------
  // The app sends what's in the Reminders list now; it gets back what to add / change / delete there,
  // then reports the new ids with appleDone().
  apple(groupId, snap) {
    const g = this.groups().find((x) => x.id === groupId); if (!g || !g.apple) throw new Error('That list isn’t linked to Reminders');
    this.absorb(g, 'apple', (snap || []).map((x) => ({ id: String(x.id), text: String(x.text || '').slice(0, 200), done: !!x.done })));
    g.last = g.last || {}; g.last.apple = now();
    this.put(g);
    setTimeout(() => this.syncGroup(g.id).catch(() => {}), 50);   // send the iPhone's changes to Alexa / Google right away
    return this.plan(g, 'apple');
  }
  appleDone(groupId, res) { const g = this.groups().find((x) => x.id === groupId); if (!g) return; this.applied(g, 'apple', res || {}); this.put(g); }
}
ListSync.norm = norm;
module.exports = ListSync;
