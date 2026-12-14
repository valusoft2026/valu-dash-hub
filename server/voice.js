// Dash AI voice: speech in → words → Dash AI (devices, lists, sequences, questions) → a reply in the chosen personality → speech out.
// Everything runs on this server: speech-to-text and voices are two small containers next to the hub
// (docker compose --profile voice up -d), both speaking the OpenAI audio API, so a cloud service can be swapped in later.
const crypto = require('crypto');

const TRAITS = ['friendly', 'sarcastic', 'mean', 'funny', 'formal'];
const DEF = {
  stt: { url: 'http://127.0.0.1:47850', model: 'Systran/faster-distil-whisper-small.en' },
  tts: { url: 'http://127.0.0.1:47851', model: 'kokoro', voice: 'af_heart', speed: 1 },
  mix: { friendly: 2, sarcastic: 0, mean: 0, funny: 1, formal: 0 },
  people: {}          // user name → { voice, mix }
};
// An AI answer made of '????' or symbols (a known local-model glitch on some GPUs) is thrown away
const sane = (t) => { const x = String(t || '').replace(/\s/g, ''); if (x.length < 2) return false; const letters = (x.match(/[\p{L}\p{N}]/gu) || []).length, q = (x.match(/[?\uFFFD]/g) || []).length; return letters / x.length > 0.6 && q / x.length < 0.15; };
let aiBrokenUntil = 0;   // the local AI just gave a broken answer: skip it for 10 minutes so replies stay fast
const norm = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

class Voice {
  constructor(o) { Object.assign(this, o); this.clips = new Map(); }   // { store, devices(), agent, weather(), llm: { url(), model() } }

  cfg() { const c = this.store.config.voice || {}; return { stt: Object.assign({}, DEF.stt, c.stt), tts: Object.assign({}, DEF.tts, c.tts), mix: Object.assign({}, DEF.mix, c.mix), people: Object.assign({}, c.people) }; }
  forUser(user) { const c = this.cfg(), p = (user && c.people[user]) || {}; return { voice: p.voice || c.tts.voice, mix: Object.assign({}, c.mix, p.mix || {}) }; }
  save(b, user) {
    const c = this.cfg(), mix = (m) => { const o = {}; TRAITS.forEach((t) => { if (m && m[t] != null) o[t] = Math.max(0, Math.min(3, Math.round(+m[t] || 0))); }); return o; };
    if (b.stt) { if (b.stt.url) c.stt.url = String(b.stt.url).slice(0, 200); if (b.stt.model) c.stt.model = String(b.stt.model).slice(0, 120); }
    if (b.tts) { if (b.tts.url) c.tts.url = String(b.tts.url).slice(0, 200); if (b.tts.voice) c.tts.voice = String(b.tts.voice).slice(0, 80); if (b.tts.speed) c.tts.speed = Math.max(0.6, Math.min(1.6, +b.tts.speed || 1)); }
    if (b.mix) Object.assign(c.mix, mix(b.mix));
    if (b.me && user) { const p = c.people[user] || {}; if (b.me.voice !== undefined) p.voice = b.me.voice ? String(b.me.voice).slice(0, 80) : undefined; if (b.me.mix) p.mix = Object.assign({}, p.mix, mix(b.me.mix)); c.people[user] = p; }
    this.store.saveConfig({ voice: c }); return this.info(user);
  }
  async info(user) {
    const c = this.cfg(), up = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(2500) }); return r.ok; } catch (e) { return false; } };
    const [stt, tts] = await Promise.all([up(c.stt.url + '/health'), up(c.tts.url + '/health')]);
    return { stt: Object.assign({ running: stt }, c.stt), tts: Object.assign({ running: tts }, c.tts), mix: c.mix, me: user ? (c.people[user] || {}) : {}, traits: TRAITS, ai: !!(await this.llm.model().catch(() => null)) };
  }
  async voices() {
    const c = this.cfg();
    const r = await fetch(c.tts.url + '/v1/audio/voices', { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!r || !r.ok) throw new Error('The voice engine isn’t running — start it on the server with: docker compose --profile voice up -d');
    const j = await r.json(); const L = (j.voices || j || []).map((v) => typeof v === 'string' ? v : v.id || v.name).filter(Boolean);
    // Kokoro names: first letter = accent (a American, b British…), second = f/m
    const acc = { a: 'American', b: 'British', e: 'Spanish', f: 'French', h: 'Hindi', i: 'Italian', j: 'Japanese', p: 'Portuguese', z: 'Chinese' };
    return L.map((id) => { const m = /^([a-z])([fm])_(.+)$/.exec(id); return m ? { id, name: m[3][0].toUpperCase() + m[3].slice(1), accent: acc[m[1]] || '', gender: m[2] === 'f' ? 'Female' : 'Male' } : { id, name: id }; });
  }

  // ---------- speech → words ----------
  async hear(audio, mime) {
    const c = this.cfg(), go = async () => {
      const fd = new FormData(); fd.append('file', new Blob([audio], { type: mime || 'audio/webm' }), 'speech.' + ((mime || '').includes('wav') ? 'wav' : 'webm'));
      fd.append('model', c.stt.model); fd.append('language', 'en'); fd.append('response_format', 'json');
      return fetch(c.stt.url + '/v1/audio/transcriptions', { method: 'POST', body: fd, signal: AbortSignal.timeout(60e3) });
    };
    let r = await go().catch(() => null);
    if (!r) throw new Error('Speech-to-text isn’t running — start it on the server with: docker compose --profile voice up -d');
    if (r.status === 404) {   // first use: the model isn't downloaded yet
      await fetch(c.stt.url + '/v1/models/' + c.stt.model, { method: 'POST', signal: AbortSignal.timeout(10 * 60e3) }).catch(() => {});
      r = await go();
    }
    if (!r.ok) throw new Error('Speech-to-text answered ' + r.status + ': ' + (await r.text()).slice(0, 160));
    return String((await r.json()).text || '').trim();
  }

  // ---------- words → speech ----------
  async speak(text, voice, fmt) {
    const c = this.cfg();
    const r = await fetch(c.tts.url + '/v1/audio/speech', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: c.tts.model, input: String(text).slice(0, 1200), voice: voice || c.tts.voice, speed: c.tts.speed, response_format: fmt === 'wav' ? 'wav' : 'mp3' }), signal: AbortSignal.timeout(60e3) }).catch(() => null);
    if (!r || !r.ok) return null;   // no voice engine: the reply still comes back as text
    const id = crypto.randomBytes(8).toString('hex'); this.clips.set(id, { buf: Buffer.from(await r.arrayBuffer()), t: Date.now() });
    for (const [k, v] of this.clips) if (Date.now() - v.t > 10 * 60e3) this.clips.delete(k);
    return 'api/voice/clip?id=' + id;
  }
  clip(id) { const c = this.clips.get(String(id || '')); return c && c.buf; }

  // ---------- questions Dash AI answers from the house itself ----------
  async answer(text) {
    const t = norm(text);
    if (/\b(weather|temperature outside|rain|forecast|how (hot|cold))\b/.test(t)) {
      const w = await this.weather().catch(() => null); if (!w || !w.current) return { say: 'I couldn’t reach the weather service just now.', display: { tile: 'say', value: 'Weather unavailable' } };
      const d = w.daily || {}, hi = d.temperature_2m_max && Math.round(d.temperature_2m_max[0]), lo = d.temperature_2m_min && Math.round(d.temperature_2m_min[0]), rain = d.precipitation_probability_max && d.precipitation_probability_max[0];
      return { say: 'It’s ' + Math.round(w.current.temperature_2m) + ' degrees outside' + (hi != null ? ', with a high of ' + hi + ' and a low of ' + lo : '') + (rain ? ', and a ' + rain + ' percent chance of rain' : '') + '.', display: { tile: 'weather', title: 'Weather', value: Math.round(w.current.temperature_2m) + '°', sub: hi != null ? 'High ' + hi + ' / Low ' + lo : '' } };
    }
    // "is the basement light on", "did I leave the garage open", "are the kitchen lights on", "is the front door locked"
    const q = /^(is|are|did i leave|did we leave|did someone leave|is there|are there|whats|what is)\b/.test(t) && /\b(on|off|open|closed|locked|unlocked)\b/.test(t);
    if (!q) return null;
    const devs = this.devices().filter((d) => d.type !== 'camera'), words = t.split(' ');
    let best = null, score = 0;
    const qNums = words.filter((w) => /^\d+$/.test(w));
    devs.forEach((d) => { const dn = norm(d.name).split(' '), dNums = dn.filter((w) => /^\d+$/.test(w)); if (qNums.length && dNums.length && !dNums.some((x) => qNums.includes(x))) return;   // "LED 1" never answers for "LED 2"
      const n = dn.filter((w) => w.length > 1 || /^\d$/.test(w)), r = norm(d.room || ''); const sing = (w) => w.replace(/s$/, ''); let s = n.filter((w) => words.includes(w) || words.includes(w + 's') || words.some((x) => sing(x) === sing(w))).length; if (r && t.includes(r)) s += 0.5; if (s && /\blights?\b/.test(t) && d.type === 'light') s += 0.6; if (s && /\b(tv|television)\b/.test(t) && d.type === 'tv') s += 0.6; if (s > score && s >= Math.min(2, n.length)) { score = s; best = d; } });
    // "is the basement light on" when no single light is called that: every light with "basement" in its name or room
    if (/\blights?\b/.test(t) && (!best || best.type !== 'light')) {
      const STOP = new Set(['is', 'are', 'the', 'a', 'did', 'i', 'we', 'leave', 'left', 'someone', 'there', 'whats', 'what', 'on', 'off', 'light', 'lights', 'in', 'any', 'still', 'my', 'our']);
      const keys = words.filter((w) => w.length > 2 && !STOP.has(w));
      if (keys.length) {
        const L = devs.filter((d) => d.type === 'light' && keys.every((k) => (norm(d.name) + ' ' + norm(d.room || '')).split(' ').some((w) => w.replace(/s$/, '') === k.replace(/s$/, ''))));
        if (L.length) { const on = L.filter((d) => d.on);
          return { say: on.length === 0 ? (L.length === 1 ? 'The ' + L[0].name + ' is off.' : 'All ' + L.length + ' ' + keys.join(' ') + ' lights are off.') : on.length === L.length && L.length > 1 ? 'All ' + L.length + ' ' + keys.join(' ') + ' lights are on.' : on.map((d) => d.name).join(', ') + (on.length === 1 ? ' is' : ' are') + ' on' + (L.length > on.length ? ', the rest are off' : '') + '.',
            display: { tile: 'state', title: keys.join(' ') + ' lights', value: on.length + ' of ' + L.length + ' on' } }; }
      }
    }
    if (!best) { // "are any lights on" → count
      if (/\blights?\b/.test(t)) { const on = devs.filter((d) => d.type === 'light' && d.on); return { say: on.length ? on.length + (on.length === 1 ? ' light is' : ' lights are') + ' on: ' + on.slice(0, 6).map((d) => d.name).join(', ') + (on.length > 6 ? ' and more' : '') + '.' : 'Every light is off.', display: { tile: 'state', title: 'Lights', value: on.length + ' on' } }; }
      return null;
    }
    const lockish = best.type === 'lock' || best.kind === 'garage';
    const st = lockish ? (best.kind === 'garage' ? (best.locked ? 'closed' : 'open') : (best.locked ? 'locked' : 'unlocked')) : (best.on ? 'on' : 'off');
    return { say: 'The ' + best.name + ' is ' + st + (best.on && best.level && best.type === 'light' ? ' at ' + best.level + ' percent' : '') + '.', display: { tile: 'state', title: best.name, value: st.toUpperCase(), action: lockish ? null : 'toggle', id: best.id } };
  }

  // ---------- the personality: rewrite the plain reply, never change the facts ----------
  async style(plain, mix, heard, wait) {
    const on = TRAITS.filter((k) => mix[k] > 0); if (!on.length || !plain) return plain;
    const model = Date.now() < aiBrokenUntil ? null : await this.llm.model().catch(() => null);
    const lv = ['', 'a little', 'quite', 'very'];
    if (model) {
      const desc = on.map((k) => lv[mix[k]] + ' ' + k).join(', ');
      const prompt = 'You are Dash, the voice of a smart home. Rewrite the reply below so it sounds ' + desc + '. "Mean" means a playful roast, never cruel or hurtful. ' +
        'Keep every fact, number and device name exactly; do not add facts; at most 30 words in one or two short spoken sentences; no emojis, no quotes, no stage directions.\n' +
        'The person said: ' + heard + '\nPlain reply: ' + plain + '\nRewritten reply:';
      try {
        const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, options: { temperature: 0.7, num_predict: 120 } }), signal: AbortSignal.timeout(wait || 20e3) });
        const j = await r.json(); let out = String(j.response || '').trim().replace(/^["“]|["”]$/g, '');
        if (out && !/[.!?…]["”']?$/.test(out)) { const cut = out.match(/^[\s\S]*[.!?](?=\s|$)/); out = cut ? cut[0] : ''; }   // stopped mid-sentence: keep whole sentences only
        const nums = (t) => (String(t).match(/\d+(?:\.\d+)?/g) || []);
        if (out && nums(out).some((n) => !nums(plain + ' ' + heard).includes(n))) { console.log('[voice] AI personality added a number that wasn’t in the answer — using the plain one:', out.slice(0, 80)); out = ''; }
        if (out && out.length < 400 && sane(out)) return out;
        if (out) { if (this.llm.bad) this.llm.bad(model); else aiBrokenUntil = Date.now() + 10 * 60e3; console.log('[voice] AI personality answer looked broken, using the plain one and switching to another model:', out.slice(0, 60)); }
      } catch (e) { /* fall back below */ }
    }
    // no local AI: a few canned touches
    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    let s = plain;
    if (mix.sarcastic >= 2) s = pick(['Oh, wonderful. ', 'Brace yourself: ', 'Shocking news: ']) + s;
    if (mix.mean >= 2) s += pick([' You’re welcome, as usual.', ' Try to keep up.', ' Write it down this time.']);
    if (mix.funny >= 2) s += pick([' Nailed it.', ' I’m basically a genius.', ' Mic drop.']);
    if (mix.friendly >= 2 && !mix.mean) s += pick([' Anything else?', ' Happy to help!', '']);
    return s;
  }

  // ---------- one turn: audio (or typed text) in, reply out ----------
  async turn(b, ctx) {
    const user = ctx && ctx.user && (ctx.user.name || ctx.user.username), t0 = Date.now(), tm = {};
    const heard = b.text ? String(b.text).trim().slice(0, 500) : await this.hear(Buffer.from(String(b.audio || ''), 'base64'), b.mime);
    tm.hear = Date.now() - t0;
    if (!heard) return { heard: '', reply: 'I didn’t catch that.', display: { tile: 'say', value: 'Didn’t catch that' } };
    const me = this.forUser(user), mix = Object.assign({}, me.mix, b.mix || {});
    let plain, display, done = [];
    const a = await this.answer(heard).catch(() => null);
    if (a) { plain = a.say; display = a.display; }
    else {
      const r = await this.agent.run(heard, ctx, b.echo || null, Date.now() >= aiBrokenUntil);
      if (r.ai && r.say && !sane(r.say)) aiBrokenUntil = Date.now() + 10 * 60e3;
      done = r.done || []; plain = r.say && sane(r.say) ? r.say : (done.length ? done.map((d) => d.what).join('. ') + '.' : 'Sorry, my thinking went fuzzy. Try asking again.');
      if (!r.ai && done.length) plain = done.map((d) => d.what).join('. ') + '.';
      display = { tile: 'say', title: done.length ? (done.every((d) => d.ok) ? 'Done' : 'Problem') : '', value: plain };
    }
    tm.think = Date.now() - t0 - tm.hear;
    const reply = await this.style(plain, mix, heard, b.quick ? 7000 : 20000);
    tm.style = Date.now() - t0 - tm.hear - tm.think;
    if (display && display.tile === 'say') display.value = reply;
    const audio = b.speak === false ? null : await this.speak(reply, b.voice || me.voice, b.fmt);
    tm.speak = Date.now() - t0 - tm.hear - tm.think - tm.style;
    console.log('[voice] “' + heard.slice(0, 60) + '” hear ' + tm.hear + ' ms · think ' + tm.think + ' · personality ' + tm.style + ' · voice ' + tm.speak);
    return { heard, plain, reply, display, done, audio, ms: tm };
  }
}
Voice.TRAITS = TRAITS;
module.exports = Voice;
