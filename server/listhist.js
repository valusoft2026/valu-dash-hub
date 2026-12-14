'use strict';
// List memory: remembers every item that has been on an Alexa list and when it was added, so the hub can
// suggest things you buy regularly ("Milk — usually every 6 days, last added 8 days ago").
// Alexa keeps checked-off items, so their dates seed the history on first run; after that the hub
// notes each new item it sees. Stored in the data folder as listhist.json.
const fs = require('fs');
const path = require('path');
const DAY = 864e5;

const norm = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^(some|a|an|the|more)\s+/, '').replace(/(ies)$/, 'y').replace(/([^s])s$/, '$1');

class ListHistory {
  constructor(dir) {
    this.file = path.join(dir, 'listhist.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = {}; }
    this.db.items = this.db.items || {};   // itemId -> { list, k, text, c (added at) }
    this.db.hide = this.db.hide || {};     // list|key -> hidden until
    this.dirty = false;
  }
  save() { if (!this.dirty) return; this.dirty = false; try { fs.writeFileSync(this.file, JSON.stringify(this.db)); } catch (e) { /* ignore */ } }
  // Called with every fresh copy of a list's items.
  see(list, items) {
    const now = Date.now();
    (items || []).forEach((i) => {
      if (!i || !i.id || this.db.items[i.id]) return;
      const k = norm(i.text); if (!k) return;
      const c = +new Date(i.created || i.t || now) || now;
      this.db.items[i.id] = { list: String(list), k, text: String(i.text).trim(), c: Math.min(c, now) };
      this.dirty = true;
    });
    const ids = Object.keys(this.db.items);
    if (ids.length > 6000) { ids.sort((a, b) => this.db.items[a].c - this.db.items[b].c).slice(0, ids.length - 6000).forEach((id) => delete this.db.items[id]); this.dirty = true; }
    this.save();
  }
  hide(list, key, days) { this.db.hide[list + '|' + key] = Date.now() + (days || 4) * DAY; this.dirty = true; this.save(); }
  // Things added at least 3 times, not on the list now, and due again by their usual rhythm.
  suggest(list, items) {
    const now = Date.now(), onList = new Set((items || []).filter((i) => !i.done).map((i) => norm(i.text)));
    const by = {};
    Object.values(this.db.items).forEach((r) => { if (r.list !== String(list)) return; (by[r.k] = by[r.k] || []).push(r); });
    const out = [];
    Object.keys(by).forEach((k) => {
      if (onList.has(k)) return;
      if ((this.db.hide[list + '|' + k] || 0) > now) return;
      // one add per day at most (adding "milk" twice in a morning is one shop)
      const days = [...new Set(by[k].map((r) => Math.floor(r.c / DAY)))].sort((a, b) => a - b);
      if (days.length < 3) return;
      const gaps = []; for (let i = 1; i < days.length; i++) gaps.push(days[i] - days[i - 1]);
      gaps.sort((a, b) => a - b);
      const every = Math.max(1, gaps[Math.floor(gaps.length / 2)]);           // the usual gap (median)
      const ago = Math.floor(now / DAY) - days[days.length - 1];
      if (every > 60 || ago < every * 0.85 || ago > every * 4 + 14) return;   // not due yet, or no longer bought
      const last = by[k].sort((a, b) => b.c - a.c)[0];
      out.push({ key: k, text: last.text.charAt(0).toUpperCase() + last.text.slice(1), every, ago, score: ago / every + days.length / 50 });
    });
    return out.sort((a, b) => b.score - a.score).slice(0, 8).map(({ score, ...x }) => x);
  }
}
ListHistory.norm = norm;
module.exports = ListHistory;
