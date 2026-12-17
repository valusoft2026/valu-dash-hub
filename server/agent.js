// Dash AI: one sentence, many actions. "Turn off the basement lights, set the kitchen to 30% and add milk to my shopping list."
// With the local AI (Ollama) it plans the steps; without it, it splits the sentence and handles each part itself or via Alexa.
const norm = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9%#]+/g, ' ').trim();
const COLORS = { red: '#FF3B30', orange: '#FF9500', yellow: '#FFD60A', green: '#34C759', blue: '#0A84FF', purple: '#AF52DE', pink: '#FF2D92', white: '#FFFFFF', warm: '#FFB547', teal: '#30B0C7', cyan: '#32D2FF', magenta: '#FF2DCB' };

function localYmd(t) { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
class Agent {
  constructor(o) { Object.assign(this, o); }   // { insights, devices(), rooms(), routines(), control(ctx,id,patch), routine(ctx,id), alexa(echo,text) }

  // ---------- without the AI: understand simple commands, send the rest to Alexa ----------
  split(text) {
    return String(text).split(/\s*(?:[.;!?]+|,?\s+and then\s+|,?\s+then\s+|,\s*and\s+|,\s+(?=(?:turn|switch|set|dim|add|remind|play|lock|unlock|run|start|stop|open|close|make|put)\b)|\s+and\s+(?=(?:turn|switch|set|dim|brighten|add|remind|play|lock|unlock|run|start|stop|open|close|make|put|what|tell)\b))\s*/i).map((s) => s.trim()).filter(Boolean);
  }
  findTargets(phrase) {
    const p = ' ' + norm(phrase) + ' ', devs = this.devices(), rooms = this.rooms();
    // longest names first so "basement office lamp" beats "basement office"
    const ds = devs.filter((d) => d.type !== 'camera' && norm(d.name).length > 2 && p.includes(' ' + norm(d.name) + ' ')).sort((a, b) => norm(b.name).length - norm(a.name).length);
    if (ds.length) return { devices: [ds[0]] };
    const r = rooms.filter((x) => norm(x.name).length > 2 && p.includes(' ' + norm(x.name) + ' ')).sort((a, b) => norm(b.name).length - norm(a.name).length)[0];
    if (r) {
      const wantPlugs = /\b(plugs?|outlets?)\b/.test(p), wantFans = /\bfans?\b/.test(p), all = /\beverything|all devices\b/.test(p);
      return { room: r, devices: devs.filter((d) => d.room === r.id && (all ? ['light', 'plug', 'fan'].includes(d.type) : wantPlugs ? d.type === 'plug' : wantFans ? (d.kind === 'fan' || /fan/i.test(d.name)) : d.type === 'light')) };
    }
    // 0.7.161: "all the basement lights" — every light whose name has all the other words in it
    const STOP = /^(turn|switch|set|dim|make|change|power|shut|please|the|all|every|my|our|of|in|to|at|on|off|and|lights?|lamps?|bulbs?|percent|brightness|bright|up|down|it|them|a|an)$/;
    const words = norm(phrase).split(' ').filter((w) => w && !STOP.test(w) && !/^\d+%?$/.test(w));
    if (words.length) {
      const hit = devs.filter((d) => d.type === 'light' && words.every((w) => (' ' + norm(d.name) + ' ').includes(' ' + w + ' ') || (' ' + norm(d.name) + ' ').includes(' ' + w.replace(/s$/, '') + ' ')));
      if (hit.length) return { devices: hit, words: words.join(' ') };
    }
    if (/\b(all|every)( the)? lights\b/.test(p)) return { devices: devs.filter((d) => d.type === 'light') };
    return null;
  }
  local(part) {
    const p = norm(part);
    let patch = null;
    const devs0 = this.devices(), byName = (txt, ok) => { const q = ' ' + norm(txt) + ' '; return devs0.filter((d) => ok(d) && norm(d.name).length > 1 && (q.includes(' ' + norm(d.name) + ' ') || (' ' + norm(d.name) + ' ').includes(q))).sort((a, b) => norm(b.name).length - norm(a.name).length)[0]; };
    // 0.7.163: "show the front door on the living room TV" — Alexa shows the camera on that Fire TV / Echo Show, like Ring does
    const cm = /^(?:please\s+)?(?:show|display|put|bring up|open)\s+(?:me\s+)?(?:the\s+)?(.+?)(?:\s+(?:camera|cam))?\s+on\s+(?:the\s+)?(.+?)$/i.exec(String(part).trim().replace(/[.!?]+$/, ''));
    if (cm) {
      const cam = byName(cm[1], (d) => d.type === 'camera'), scr = byName(cm[2], (d) => (d.type === 'tv' || d.type === 'echo') && /^echo:/.test(d.id));
      if (cam && scr) return { cast: { cam, scr } };
    }
    // 0.7.163: volume — "set the kitchen echo volume to 30%", "volume 40", "turn it up", "louder", "mute"
    if (/\bvolume\b|\blouder\b|\bquieter\b|\bsofter\b|\bmute\b|\bunmute\b|\bturn (it|this|that) (up|down)\b|\btoo (loud|quiet)\b/.test(p)) {
      const n = (/(\d{1,3})\s*(?:%|percent)?/.exec(p) || [])[1];
      const delta = /\btoo loud\b/.test(p) ? -10 : /\btoo quiet\b/.test(p) ? 10 : /\b(louder|up|raise|increase)\b/.test(p) ? 10 : /\b(quieter|softer|down|lower|decrease)\b/.test(p) ? -10 : 0;
      const vol = /\bmute\b/.test(p) && !/\bunmute\b/.test(p) ? 0 : n != null ? Math.max(0, Math.min(100, +n)) : null;
      if (vol != null || delta) {
        const spk = byName(part, (d) => d.type === 'echo' || d.type === 'tv');
        return { volume: { dev: spk || null, vol, delta } };
      }
    }
    // a saved look by name ("movie night", "set the office light to reading")
    const looks = (this.looks ? this.looks() : []).filter((l) => norm(l.name).length > 2 && (' ' + p + ' ').includes(' ' + norm(l.name) + ' ')).sort((a, b) => norm(b.name).length - norm(a.name).length);
    if (looks.length) { const devs = this.devices(), L = looks[0], d = devs.find((x) => x.id === L.dev); if (d) { const pt = Object.assign({}, L.patch); delete pt.fx; return { patch: pt, devices: [d] }; } }
    const pct = (/(\d{1,3})\s*%|\bto (\d{1,3})\b(?! ?degrees)/.exec(p) || []);
    const lvl = pct[1] || pct[2];
    const col = Object.keys(COLORS).find((c) => new RegExp('\\b' + c + '\\b').test(p));
    if (/\b(turn|switch|shut|power)\b.*\boff\b|\boff\b.*\b(lights?|plugs?|fans?)\b|^off\b/.test(p)) patch = { on: false };
    else if (/\b(dim|set|make|turn|bright)/.test(p) && lvl != null) patch = { on: true, level: Math.max(1, Math.min(100, +lvl)) };
    else if (/\b(turn|set|make|change)\b/.test(p) && col) patch = { on: true, color: COLORS[col] };
    else if (/\b(turn|switch|power)\b.*\bon\b|^on\b/.test(p)) patch = { on: true };
    if (!patch) {
      const rt = this.routines().find((r) => /\b(run|start|do)\b/.test(p) && p.includes(norm(r.name)));
      return rt ? { routine: rt } : null;
    }
    const t = this.findTargets(part);
    if (!t || !t.devices.length) return { patch, devices: null };   // a command with no device named: the run uses the one before ("…and set them to 31%")
    return { patch, devices: t.devices, room: t.room };
  }

  // ---------- with the AI ----------
  async plan(text, model) {
    const devs = this.devices().filter((d) => d.type !== 'camera').map((d) => ({ id: d.id, name: d.name, type: d.type, room: (this.rooms().find((r) => r.id === d.room) || {}).name || '', on: !!d.on, level: d.level }));
    const prompt = 'You control a smart home dashboard. Turn the user\'s request into a JSON object {"actions":[...],"say":"short friendly reply"}.\n' +
      'Action types:\n' +
      '{"do":"device","id":"<device id>","on":true|false,"level":1-100,"color":"#RRGGBB"}  (only include the fields that change)\n' +
      '{"do":"routine","id":"<routine id>"}\n' +
      '{"do":"list","text":"<one item>"}  — add an item to the household\'s main list (one action per item). Use this when they say add/put/get something without naming a list, or name the main list.\n' +
      (this.addEvent ? '{"do":"event","title":"<what>","start":"YYYY-MM-DDTHH:MM","end":"YYYY-MM-DDTHH:MM","where":"<place, optional>"}  — put an event on the calendar (local time; leave out "end" for one hour). For a whole day use {"do":"event","title":"<what>","day":"YYYY-MM-DD","allDay":true}. Use this whenever they ask to add, put or schedule something on the calendar, or to book an appointment.\n' : '') +
      '{"do":"alexa","text":"<what to say to Alexa>"}  — use this for reminders, timers, alarms, shopping and to-do lists, music, weather, questions, and any device not listed.\n' +
      'Rules: one action per device. "Lights in <room>" means every light device in that room. Never invent ids. If the user only asks a question about the home (what is on, etc.), answer in "say" with no actions.\n' +
      'Devices: ' + JSON.stringify(devs) + '\nRoutines: ' + JSON.stringify(this.routines().map((r) => ({ id: r.id, name: r.name }))) + '\n' +
      'Now: ' + new Date().toLocaleString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' (today is ' + localYmd(Date.now()) + ')\n' +
      'Request: ' + JSON.stringify(text) + '\nJSON:';
    const r = await fetch(this.insights.llmUrl() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, format: 'json', options: { temperature: 0.1, num_predict: 600 } }), signal: AbortSignal.timeout(90000) });
    const j = await r.json(); if (j.error) throw new Error(j.error);
    const o = JSON.parse(String(j.response || '{}'));
    return { actions: Array.isArray(o.actions) ? o.actions : [], say: String(o.say || '') };
  }
  async aiModel() {
    try { return await this.insights.goodModel(); } catch (e) { return null; }
  }

  async run(text, ctx, echo, useAi) {
    text = String(text || '').trim().slice(0, 500); if (!text) throw new Error('Say or type something first');
    const done = [];
    // 0.7.239: "I had two slices of pizza" / "I ate a cookie" / "log a banana" → the person's Health food log
    if (this.food && /^(hey dash[, ]+|dash[, ]+)?(i (just |also )?(had|ate|drank|have eaten)|i'?m (eating|drinking)|log (a |an |my |some )?|just (had|ate))\b/i.test(text) && !/\b(turn|light|lock|timer|remind)\b/i.test(text)) {
      try { const say = await this.food(text, ctx); if (say) return { ai: null, say, done: [{ ok: true, what: say }] }; } catch (e) { return { ai: null, say: e.message, done: [{ ok: false, what: e.message }] }; }
    }
    // 0.7.159: plain device commands ("turn off the basement lights") are done straight away by Valu Dash itself — no
    // waiting for the AI, and never handed to Alexa (which can't reach Govee/WLED lights). The AI is for everything else.
    const parts0 = this.split(text), quick = parts0.map((p) => this.local(p));
    quick.forEach((l, i) => { if (l && l.patch && !l.devices && i > 0 && quick[i - 1] && quick[i - 1].devices) { l.devices = quick[i - 1].devices; l.room = quick[i - 1].room; } });
    if (quick.length && quick.every((l) => l && (l.devices || l.routine || l.cast || l.volume))) {
      for (let i = 0; i < quick.length; i++) {
        const l = quick[i];
        try {
          if (l.cast) { await this.alexa(l.cast.scr.id, 'show ' + l.cast.cam.name); done.push({ ok: true, what: 'Showing ' + l.cast.cam.name + ' on ' + l.cast.scr.name }); continue; }
          if (l.volume) {
            const v = l.volume, sat = ctx && ctx.sess && ctx.sess.sat;
            if (v.dev) { const cur = typeof v.dev.volume === 'number' ? v.dev.volume : 50, nv = v.vol != null ? v.vol : Math.max(0, Math.min(100, cur + v.delta)); await this.control(ctx, v.dev.id, { volume: nv }); done.push({ ok: true, what: v.dev.name + ' volume ' + nv + '%' }); }
            else if (sat && this.satVolume) { const nv = await this.satVolume(sat, v.vol, v.delta); done.push({ ok: true, what: 'Volume ' + nv + '%' }); }
            else throw new Error('Which speaker? Say its name, like “set the kitchen Echo volume to 30”');
            continue;
          }
          if (l.routine) { await this.routine(ctx, l.routine.id); done.push({ ok: true, what: 'Ran “' + l.routine.name + '”' }); }
          else { await Promise.all(l.devices.map((d) => this.control(ctx, d.id, l.patch))); done.push({ ok: true, what: (l.room && l.devices.length > 1 ? l.room.name + ' (' + l.devices.length + ')' : l.devices.map((d) => d.name).join(', ')) + ' — ' + (l.patch.on === false ? 'off' : l.patch.level != null ? l.patch.level + '%' : l.patch.color ? 'colour' : 'on') }); }
        } catch (e) { done.push({ ok: false, what: parts0[i] + ' — ' + e.message }); }
      }
      return { ai: null, say: done.every((d) => d.ok) ? 'Done.' : 'Some of that didn’t work.', done };
    }
    // 0.7.164: a question about the world (not the house) is answered from a web search
    if (this.research && require('./research').isResearch(text) && !this.findTargets(text)) {
      try { const r = await this.research.answer(text); return { ai: 'search', say: r.say, done: [], sources: r.sources || [] }; } catch (e) { /* fall through */ }
    }
    const model = useAi !== false ? await this.aiModel() : null;
    if (model) {
      try {
        const pl = await this.plan(text, model), devs = this.devices();
        for (const a of pl.actions.slice(0, 25)) {
          try {
            if (a.do === 'device') { const d = devs.find((x) => x.id === a.id); if (!d) continue; const patch = {}; ['on', 'level', 'color'].forEach((k) => { if (a[k] != null) patch[k] = a[k]; }); if (patch.level != null) patch.level = Math.max(1, Math.min(100, +patch.level)); await this.control(ctx, d.id, patch); done.push({ ok: true, what: d.name + ' — ' + (patch.on === false ? 'off' : patch.level != null ? patch.level + '%' : patch.color ? 'colour' : 'on') }); }
            else if (a.do === 'routine') { const r = this.routines().find((x) => x.id === a.id); if (!r) continue; await this.routine(ctx, r.id); done.push({ ok: true, what: 'Ran “' + r.name + '”' }); }
            else if (a.do === 'list' && a.text && this.addToList) { const nm = await this.addToList(String(a.text).slice(0, 120)); done.push({ ok: true, what: 'Added “' + a.text + '” to ' + nm }); }
            else if (a.do === 'event' && a.title && this.addEvent) { const r = await this.addEvent(a); done.push({ ok: true, what: 'Added “' + a.title + '” to ' + r.calendar + ' · ' + r.when }); }
            else if (a.do === 'alexa' && a.text) { await this.alexa(echo, String(a.text).slice(0, 300)); done.push({ ok: true, what: 'Alexa: “' + a.text + '”' }); }
          } catch (e) { done.push({ ok: false, what: (a.text || a.id || a.do) + ' — ' + e.message }); }
        }
        return { ai: model, say: pl.say || (done.length ? 'Done.' : 'I wasn’t sure what to do — try saying it another way.'), done };
      } catch (e) { done.length = 0; /* fall through to the simple way */ }
    }
    for (const part of this.split(text)) {
      const l = this.local(part);
      const ad = this.addToList && /^\s*(?:please\s+)?(?:add|put)\s+(.+?)(?:\s+(?:to|on)\s+(?:my|the|our)\s+(?:main\s+|default\s+)?list)?\s*$/i.exec(part);
      if (!l && ad && !/\s(?:to|on)\s+(?:my|the|our)\s+(?!main|default)\w+\s+list\s*$/i.test(part)) {
        try { const items = ad[1].split(/\s*(?:,|\band\b)\s*/i).filter(Boolean).slice(0, 10); let nm = ''; for (const it of items) nm = await this.addToList(it.slice(0, 120)); done.push({ ok: true, what: 'Added ' + items.join(', ') + ' to ' + nm }); }
        catch (e) { done.push({ ok: false, what: part + ' — ' + e.message }); }
        continue;
      }
      try {
        if (l && l.routine) { await this.routine(ctx, l.routine.id); done.push({ ok: true, what: 'Ran “' + l.routine.name + '”' }); }
        else if (l && l.devices) { await Promise.all(l.devices.map((d) => this.control(ctx, d.id, l.patch))); done.push({ ok: true, what: (l.room && l.devices.length > 1 ? l.room.name + ' (' + l.devices.length + ')' : l.devices.map((d) => d.name).join(', ')) + ' — ' + (l.patch.on === false ? 'off' : l.patch.level ? l.patch.level + '%' : l.patch.color ? 'colour' : 'on') }); }
        else { await this.alexa(echo, part); done.push({ ok: true, what: 'Alexa: “' + part + '”' }); }
      } catch (e) { done.push({ ok: false, what: part + ' — ' + e.message }); }
    }
    return { ai: null, say: done.every((x) => x.ok) ? 'Done.' : 'Some of that didn’t work.', done };
  }
}
module.exports = Agent;
