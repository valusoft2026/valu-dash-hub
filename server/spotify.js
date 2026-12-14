// Spotify for each person: sign in once (your own Spotify app, free), then your playlists show on the Media page.
// Valu Dash plays them through Alexa by name, on any speaker. Sign-in ends on a http://127.0.0.1 page that won't load;
// you paste that address back in (same as Google Calendar).
const REDIRECT = 'http://127.0.0.1:8888/callback';
const SCOPE = 'playlist-read-private playlist-read-collaborative user-library-read user-read-playback-state user-modify-playback-state';

class Spotify {
  constructor(store) { this.store = store; this.tok = {}; }
  cfg() { return this.store.config.spotify || {}; }
  save(p) { this.store.saveConfig({ spotify: Object.assign({}, this.cfg(), p) }); }
  users() { return this.cfg().users || {}; }
  // Whose Spotify this person sees: their own if they signed in, otherwise the one an admin chose to share with the house.
  eff(user) { const us = this.users(), sh = this.cfg().shareUser; return (us[user] || {}).refresh ? user : (sh && (us[sh] || {}).refresh ? sh : user); }
  status(user) { const c = this.cfg(), us = this.users(), u = us[user] || {}, e = this.eff(user); return { hasClient: !!(c.clientId && c.clientSecret), connected: !!(us[e] || {}).refresh, own: !!u.refresh, name: (us[e] || {}).name || '', sharedBy: e !== user ? e : '', sharing: c.shareUser === user && !!u.refresh, redirect: REDIRECT }; }
  share(user, on) { if (on && !(this.users()[user] || {}).refresh) throw new Error('Sign in to Spotify first'); this.save({ shareUser: on ? user : (this.cfg().shareUser === user ? '' : this.cfg().shareUser || '') }); return this.status(user); }
  setClient(b) {
    const id = String(b.clientId || '').trim(), sec = String(b.clientSecret || '').trim();
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('The Spotify Client ID is 32 letters and numbers — copy it again');
    if (!/^[a-f0-9]{32}$/i.test(sec)) throw new Error('The Client secret is 32 letters and numbers — tap "View client secret" and copy it');
    this.save({ clientId: id, clientSecret: sec }); return { ok: true };
  }
  redir(r) { r = String(r || ''); return /^https:\/\/[a-z0-9.-]+(:\d+)?\/$/i.test(r) ? r : REDIRECT; }   // the hub's own https address (comes back by itself) or the paste-it-back address
  authUrl(redirect) {
    const c = this.cfg(); if (!c.clientId) throw new Error('Set up the Spotify app in Settings first');
    return { url: 'https://accounts.spotify.com/authorize?' + new URLSearchParams({ client_id: c.clientId, response_type: 'code', redirect_uri: this.redir(redirect), scope: SCOPE, show_dialog: 'true' }), redirect: this.redir(redirect) };
  }
  async token(body) {
    const c = this.cfg();
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(c.clientId + ':' + c.clientSecret).toString('base64') }, body: new URLSearchParams(body), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Spotify: ' + (j.error_description || j.error || r.status));
    return j;
  }
  async finish(user, pasted, redirect) {
    const s = String(pasted || '').trim(), m = /[?&]code=([^&#\s]+)/.exec(s), code = m ? decodeURIComponent(m[1]) : s;
    if (!code || code.length < 20) throw new Error('Paste the whole address from the page Spotify sent you to (it starts with http://127.0.0.1)');
    const j = await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.redir(redirect) });
    this.tok[user] = { at: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
    const me = await this.api(user, '/me').catch(() => ({}));
    const us = Object.assign({}, this.users()); us[user] = { refresh: j.refresh_token, name: me.display_name || me.id || '' }; this.save({ users: us });
    return this.status(user);
  }
  signOut(user) { const us = Object.assign({}, this.users()); delete us[user]; delete this.tok[user]; this.save({ users: us }); return { ok: true }; }
  async access(user) {
    const t = this.tok[user]; if (t && Date.now() < t.exp) return t.at;
    const u = this.users()[user]; if (!u || !u.refresh) throw new Error('Sign in to Spotify first');
    const j = await this.token({ grant_type: 'refresh_token', refresh_token: u.refresh });
    if (j.refresh_token) { const us = Object.assign({}, this.users()); us[user] = Object.assign({}, us[user], { refresh: j.refresh_token }); this.save({ users: us }); }
    this.tok[user] = { at: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 }; return j.access_token;
  }
  async api(user, path) {
    user = this.eff(user);
    const at = this.tok[user] && Date.now() < this.tok[user].exp ? this.tok[user].at : await this.access(user);
    const r = await fetch('https://api.spotify.com/v1' + path, { headers: { Authorization: 'Bearer ' + at }, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Spotify: ' + ((j.error && j.error.message) || r.status)); return j;
  }
  async playlists(user) {
    const out = []; let next = '/me/playlists?limit=50';
    for (let i = 0; i < 4 && next; i++) { const j = await this.api(user, next); (j.items || []).forEach((p) => p && out.push({ id: p.id, name: p.name, tracks: ((p.tracks || p.items || {}).total) || 0, art: ((p.images || [])[0] || {}).url || '', owner: (p.owner && p.owner.display_name) || '' })); next = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null; }
    return out;
  }
  // Pause / play / skip straight through Spotify (needs Premium, and a sign-in made after this was added).
  async cmd(user, c) {
    const M = { pause: ['PUT', '/me/player/pause'], play: ['PUT', '/me/player/play'], next: ['POST', '/me/player/next'], previous: ['POST', '/me/player/previous'] }[c]; if (!M) throw new Error('Spotify can’t do that one');
    const e = this.eff(user), at = this.tok[e] && Date.now() < this.tok[e].exp ? this.tok[e].at : await this.access(e);
    const r = await fetch('https://api.spotify.com/v1' + M[1], { method: M[0], headers: { Authorization: 'Bearer ' + at, 'Content-Length': '0' }, signal: AbortSignal.timeout(12000) });
    if (r.ok || r.status === 204) return { ok: true };
    const j = await r.json().catch(() => ({})), msg = (j.error && j.error.message) || String(r.status);
    throw new Error(r.status === 401 || /scope/i.test(msg) ? 'Sign out of Spotify in Settings → Music and sign in again to allow pause and skip' : r.status === 403 ? 'Spotify only allows this with Premium' : 'Spotify: ' + msg);
  }
  async send(user, method, path, body) {
    const e = this.eff(user), at = this.tok[e] && Date.now() < this.tok[e].exp ? this.tok[e].at : await this.access(e);
    const r = await fetch('https://api.spotify.com/v1' + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + at }, body ? { 'Content-Type': 'application/json' } : { 'Content-Length': '0' }), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000) });
    if (r.ok || r.status === 204) return { ok: true };
    const j = await r.json().catch(() => ({})), msg = (j.error && j.error.message) || String(r.status);
    throw new Error(r.status === 401 || /scope/i.test(msg) ? 'Sign out of Spotify in Settings → Music and sign in again to allow this' : r.status === 403 ? 'Spotify only allows this with Premium' : r.status === 404 ? 'Spotify can’t find that device — open Spotify on it first' : 'Spotify: ' + msg);
  }
  // Anything Spotify itself can play on: a computer or phone with Spotify open, and speakers with Spotify built in.
  async devices(user) {
    if (!(this.users()[this.eff(user)] || {}).refresh) return [];
    const j = await this.api(user, '/me/player/devices').catch(() => ({}));
    return (j.devices || []).filter((d) => d && d.id && !d.is_restricted).map((d) => ({ id: d.id, name: d.name || 'Spotify device', kind: String(d.type || '').toLowerCase(), active: !!d.is_active, volume: d.volume_percent == null ? null : d.volume_percent }));
  }
  // Play something by name on one of those: "playlist X", "shuffle playlist X", "Song by Artist", or just words.
  async playOn(user, device, text) {
    device = String(device || ''); let q = String(text || '').trim(); if (!device) throw new Error('Pick a Spotify device'); if (!q) throw new Error('Type what to play');
    const shuffle = /^shuffle\s+/i.test(q); q = q.replace(/^shuffle\s+/i, '');
    const isPl = /^playlist\s+/i.test(q); q = q.replace(/^playlist\s+/i, '');
    let body = null, what = q;
    if (isPl) {
      const mine = (await this.playlists(user).catch(() => [])).find((p) => p.name.toLowerCase() === q.toLowerCase());
      if (mine) { body = { context_uri: 'spotify:playlist:' + mine.id }; what = mine.name; }
      else { const j = await this.api(user, '/search?type=playlist&limit=5&q=' + encodeURIComponent(q)); const pl = ((j.playlists || {}).items || []).filter(Boolean)[0]; if (pl) { body = { context_uri: pl.uri }; what = pl.name; } }
    } else {
      const m = /^(.*?)\s+by\s+(.+)$/i.exec(q), sq = m ? 'track:' + m[1] + ' artist:' + m[2] : q;
      let j = await this.api(user, '/search?type=track&limit=5&q=' + encodeURIComponent(sq)); let t = ((j.tracks || {}).items || []).filter(Boolean)[0];
      if (!t && m) { j = await this.api(user, '/search?type=track&limit=5&q=' + encodeURIComponent(q)); t = ((j.tracks || {}).items || []).filter(Boolean)[0]; }
      if (t) { body = { uris: [t.uri] }; what = t.name + ((t.artists || [])[0] ? ' by ' + t.artists[0].name : ''); }
    }
    if (!body) throw new Error('Spotify found nothing called “' + q + '”');
    if (shuffle) await this.send(user, 'PUT', '/me/player/shuffle?state=true&device_id=' + encodeURIComponent(device)).catch(() => {});
    await this.send(user, 'PUT', '/me/player/play?device_id=' + encodeURIComponent(device), body);
    return { ok: true, playing: what };
  }
  // What this person's Spotify is playing right now (Alexa often reports nothing for Spotify).
  async now(user) {
    if (!(this.users()[this.eff(user)] || {}).refresh) return { playing: false };
    let j; try { j = await this.api(user, '/me/player?additional_types=track,episode'); } catch (e) { return { playing: false }; }
    const t = j && j.item; if (!t) return { playing: false };
    return { playing: !!j.is_playing, name: t.name || '', artist: (t.artists || []).map((a) => a.name).filter(Boolean).slice(0, 2).join(', ') || (t.show && t.show.name) || '', album: (t.album && t.album.name) || '', art: (((t.album && t.album.images) || t.images || [])[0] || {}).url || '', device: (j.device && j.device.name) || '', pos: j.progress_ms || 0, dur: t.duration_ms || 0, shuffle: !!j.shuffle_state, from: (j.context && j.context.type) || '' };
  }
  // The songs in one playlist (Spotify has called the list both "tracks" and "items" — ask for either).
  async tracks(user, id) {
    id = String(id || ''); if (!/^[A-Za-z0-9]{10,40}$/.test(id)) throw new Error('That playlist isn’t there');
    const out = []; let total = 0, next = '/playlists/' + id + '/tracks?limit=100', alt = '/playlists/' + id + '/items?limit=100';
    for (let i = 0; i < 5 && next; i++) {
      let j; try { j = await this.api(user, next); } catch (e) { if (i === 0 && alt) { next = alt; alt = null; i--; continue; } throw e; }
      total = j.total || total;
      (j.items || []).forEach((it) => { const t = it && (it.track || it.item); if (!t || !t.name) return; out.push({ name: t.name, artist: (t.artists || []).map((a) => a.name).filter(Boolean).slice(0, 2).join(', ') || (t.show && t.show.name) || '', album: (t.album && t.album.name) || '', art: (((t.album && t.album.images) || []).slice(-1)[0] || {}).url || '', ms: t.duration_ms || 0 }); });
      next = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
    }
    return { total: total || out.length, tracks: out };
  }
}
module.exports = Spotify;
