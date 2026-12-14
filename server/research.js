'use strict';
// Research answers for Dash (0.7.164): search the web with the private SearXNG container, then let the hub's own AI
// answer in one or two spoken sentences using only those results. Free and private; no account.
const SEARCH = process.env.VALU_SEARCH_URL || 'http://127.0.0.1:47852';

// Questions for the web (not the house): who/what/when/where/why/how…, "look up", "search for", store hours…
function isResearch(t) {
  const p = String(t || '').toLowerCase().trim();
  if (/\b(turn|switch|set|dim|lock|unlock|open|close|play|pause|stop|start|run|add|remind|timer|alarm|volume|louder|quieter|show)\b/.test(p.split(' ').slice(0, 2).join(' '))) return false;
  if (/\b(weather|rain|snow|temperature outside|forecast)\b/.test(p)) return false;   // the hub answers these itself
  return /^(who|what|when|where|why|how|which|is|are|was|were|does|do|did|can|could|will|should|tell me|look up|search|find|google)\b/.test(p) || /\b(open|hours|close|closing|near me|nearest|phone number|address of)\b/.test(p);
}

class Research {
  constructor(o) { Object.assign(this, o); }   // { llm: { url(), model() }, place() }
  async search(q) {
    const r = await fetch(SEARCH + '/search?format=json&safesearch=1&language=en-US&q=' + encodeURIComponent(q), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('search said ' + r.status);
    const j = await r.json();
    const answers = (j.answers || []).map((a) => (typeof a === 'string' ? a : a.answer || '')).filter(Boolean).slice(0, 2);
    const info = (j.infoboxes || []).map((b) => (b.infobox || '') + ': ' + String(b.content || '').slice(0, 400)).slice(0, 1);
    const res = (j.results || []).slice(0, 6).map((x) => ({ title: String(x.title || '').slice(0, 120), text: String(x.content || '').slice(0, 300), url: x.url }));
    return { answers, info, res };
  }
  async answer(question) {
    let q = String(question || '').trim().replace(/^(hey dash|dash|ok)[, ]+/i, '').replace(/^(please\s+)?(look up|search( for)?|google|find)\s+/i, '');
    const place = this.place ? this.place() : '';
    if (place && /\b(near me|nearest|closest|open|hours|close|closing)\b/i.test(q) && !/\bin [A-Z]/.test(question)) q += ' ' + place;
    let found;
    try { found = await this.search(q); }
    catch (e) { return { say: 'I can’t search the web right now — the search engine on the server isn’t running.', err: e.message }; }
    if (!found.res.length && !found.answers.length && !found.info.length) return { say: 'I couldn’t find anything about that online.' };
    const model = await this.llm.model();
    const lines = found.answers.map((a) => 'Direct answer: ' + a).concat(found.info.map((i) => 'Info: ' + i), found.res.map((x, i) => (i + 1) + '. ' + x.title + ' — ' + x.text));
    if (!model) return { say: found.answers[0] || (found.res[0].title + '. ' + found.res[0].text).slice(0, 220), sources: found.res.map((x) => x.url) };
    const today = new Date().toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const prompt = 'You are Dash, a home assistant speaking out loud. It is ' + today + (place ? ', near ' + place : '') + '.\n' +
      'Answer the question in one or two short spoken sentences (at most 40 words), using ONLY the search results below. ' +
      'Give the actual answer (names, times, numbers), not advice to search. If the results do not contain the answer, say "I couldn’t find that." ' +
      'No lists, no links, no emojis.\n\nQuestion: ' + question + '\n\nSearch results:\n' + lines.join('\n');
    try {
      const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, keep_alive: '30m', options: { temperature: 0.2, num_predict: 120 } }), signal: AbortSignal.timeout(25000) });
      const j = await r.json(); let say = String(j.response || '').trim().replace(/^["“]|["”]$/g, '');
      if (!say || /(.)\1{5,}/.test(say.replace(/\s/g, ''))) throw new Error('empty');
      if (!/[.!?]["”']?$/.test(say)) { const m = say.match(/^[\s\S]*[.!?](?=\s|$)/); if (m) say = m[0]; }
      return { say, sources: found.res.map((x) => x.url) };
    } catch (e) {
      return { say: found.answers[0] || (found.res[0].title + '. ' + found.res[0].text).slice(0, 220), sources: found.res.map((x) => x.url) };
    }
  }
}
module.exports = { Research, isResearch };
