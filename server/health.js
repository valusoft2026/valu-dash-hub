'use strict';
// Health (0.7.238): per-person fitness (stats → weekly workout plan from the hub's own AI, with a basic planner when no AI is
// installed), a workout log, YouTube how-to videos for each exercise (found with the private SearXNG search), medicine
// reminders (app notification and, if chosen, an Echo announcement) and daily numbers sent in by the iPhone app from
// Apple Health. Everything is kept per person in config.health[username]; nobody else can read it.
const fs = require('fs'), path = require('path'), mail = require('./mail');
const { Food } = require('./food');
const SEARCH = process.env.VALU_SEARCH_URL || 'http://127.0.0.1:47852';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const GOALS = { lose: 'Lose weight', strength: 'Get stronger', fit: 'Stay fit', endurance: 'More stamina', mobility: 'Move better' };
const EQUIP = ['none', 'dumbbells', 'kettlebell', 'bands', 'bench', 'pullup', 'treadmill', 'bike', 'gym'];

// Exercise library: [name, needs (any of), category, level 1-3, avoid-if (body parts)]
const LIB = [
  ['Push-ups', ['none'], 'push', 2, ['shoulder', 'wrist']], ['Incline push-ups', ['none'], 'push', 1, ['wrist']], ['Knee push-ups', ['none'], 'push', 1, ['wrist']],
  ['Pike push-ups', ['none'], 'push', 3, ['shoulder', 'wrist']], ['Dumbbell bench press', ['dumbbells'], 'push', 2, ['shoulder']], ['Dumbbell shoulder press', ['dumbbells'], 'push', 2, ['shoulder']],
  ['Band chest press', ['bands'], 'push', 1, []], ['Bench dips', ['bench', 'none'], 'push', 2, ['shoulder', 'wrist']], ['Dumbbell floor press', ['dumbbells'], 'push', 1, []],
  ['Dumbbell row', ['dumbbells'], 'pull', 1, ['back']], ['Band row', ['bands'], 'pull', 1, []], ['Pull-ups', ['pullup'], 'pull', 3, ['shoulder']], ['Chin-ups', ['pullup'], 'pull', 3, ['shoulder', 'elbow']],
  ['Band face pull', ['bands'], 'pull', 1, []], ['Kettlebell high pull', ['kettlebell'], 'pull', 2, ['shoulder', 'back']], ['Superman hold', ['none'], 'pull', 1, ['back']],
  ['Reverse snow angels', ['none'], 'pull', 1, []], ['Dumbbell bicep curl', ['dumbbells'], 'pull', 1, ['elbow']], ['Band pull-apart', ['bands'], 'pull', 1, []],
  ['Bodyweight squat', ['none'], 'legs', 1, ['knee']], ['Goblet squat', ['dumbbells', 'kettlebell'], 'legs', 2, ['knee']], ['Reverse lunge', ['none'], 'legs', 2, ['knee']],
  ['Glute bridge', ['none'], 'legs', 1, []], ['Romanian deadlift', ['dumbbells', 'kettlebell'], 'legs', 2, ['back']], ['Step-ups', ['bench'], 'legs', 2, ['knee']],
  ['Wall sit', ['none'], 'legs', 1, ['knee']], ['Calf raises', ['none'], 'legs', 1, ['ankle']], ['Kettlebell swing', ['kettlebell'], 'legs', 3, ['back']], ['Side-lying leg raises', ['none'], 'legs', 1, []],
  ['Plank', ['none'], 'core', 1, ['shoulder']], ['Dead bug', ['none'], 'core', 1, []], ['Bird dog', ['none'], 'core', 1, []], ['Side plank', ['none'], 'core', 2, ['shoulder']],
  ['Bicycle crunch', ['none'], 'core', 2, ['back', 'neck']], ['Mountain climbers', ['none'], 'core', 2, ['wrist', 'knee']], ['Heel taps', ['none'], 'core', 1, ['neck']],
  ['Brisk walk', ['none'], 'cardio', 1, []], ['Treadmill walk or jog', ['treadmill'], 'cardio', 1, []], ['Stationary bike', ['bike'], 'cardio', 1, []],
  ['Jumping jacks', ['none'], 'cardio', 1, ['knee', 'ankle']], ['High knees', ['none'], 'cardio', 2, ['knee']], ['Burpees', ['none'], 'cardio', 3, ['knee', 'back', 'wrist']],
  ['Cat-cow stretch', ['none'], 'mobility', 1, []], ['World\'s greatest stretch', ['none'], 'mobility', 1, []], ['Hip flexor stretch', ['none'], 'mobility', 1, []],
  ['Child\'s pose', ['none'], 'mobility', 1, ['knee']], ['Thoracic rotations', ['none'], 'mobility', 1, []], ['Hamstring stretch', ['none'], 'mobility', 1, []], ['Shoulder circles', ['none'], 'mobility', 1, []],
];
const SPLITS = { 1: ['full'], 2: ['fullA', 'fullB'], 3: ['fullA', 'fullB', 'fullA'], 4: ['upper', 'lower', 'upper', 'lower'], 5: ['upper', 'lower', 'cardio', 'upper', 'lower'], 6: ['push', 'pull', 'legs', 'push', 'pull', 'legs'], 7: ['upper', 'lower', 'cardio', 'push', 'pull', 'legs', 'mobility'] };
const FOCUS = { full: ['Full body', ['push', 'pull', 'legs', 'core']], fullA: ['Full body A', ['legs', 'push', 'pull', 'core']], fullB: ['Full body B', ['pull', 'legs', 'push', 'core']],
  upper: ['Upper body', ['push', 'pull', 'push', 'pull', 'core']], lower: ['Legs and core', ['legs', 'legs', 'legs', 'core', 'core']], cardio: ['Cardio and core', ['cardio', 'core', 'cardio', 'core']],
  push: ['Push (chest, shoulders)', ['push', 'push', 'push', 'core']], pull: ['Pull (back, arms)', ['pull', 'pull', 'pull', 'core']], legs: ['Legs', ['legs', 'legs', 'legs', 'legs']], mobility: ['Stretch and mobility', ['mobility', 'mobility', 'mobility', 'mobility', 'mobility']] };

const COACH = {
  nice: ['Time for your workout — you’ve got this.', 'Your workout is waiting. Even ten minutes counts.', 'Ready when you are: today’s workout is on Valu Dash.'],
  firm: ['Workout time. No excuses today — get moving.', 'You planned this workout. Go do it.', 'Stop scrolling. Shoes on. Workout starts now.'],
  mean: ['Get your lazy butt off that couch and start walking. Now.', 'That couch isn’t going anywhere, and apparently neither are you. Move it.', 'Wow. Still sitting? Your workout called — it’s embarrassed for you. Get up.',
    'You told me to be mean, so here it is: quit making excuses and get moving, soldier.', 'Drop the snacks. Pick up your feet. Walk. Now.', 'Your future self is begging you. Your current self is a potato. Fix it — go.'],
};
const STEPS = { nice: (n, g) => 'You’re at ' + n + ' steps of ' + g + '. A short walk would get you there.', firm: (n, g) => n + ' steps. Goal is ' + g + '. Go walk.',
  mean: (n, g) => 'Only ' + n + ' steps? My vacuum moves more than you. Get up and walk — ' + g + ' is the goal.' };
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const day = (t) => { const d = new Date(t || Date.now()); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n || 200);
const num = (v, lo, hi) => { const n = Number(v); return isFinite(n) && n >= lo && n <= hi ? Math.round(n * 10) / 10 : null; };

class Health {
  constructor(o) {   // { store, llm: { url(), model() }, notify, announce(text, ids), snapshot(camId), dataDir, camName(id), email(user) }
    Object.assign(this, o); this.fired = {}; this.camBusy = {};
    this.food = new Food({ llm: this.llm, cache: () => this.store.config.foodCache || {}, saveCache: (k, v) => { const c = Object.assign({}, this.store.config.foodCache || {}); c[k] = v; const ks = Object.keys(c); if (ks.length > 800) delete c[ks[0]]; this.store.saveConfig({ foodCache: c }); } });
    this.picDir = path.join(this.dataDir || '.', 'health-pics');
    setInterval(() => this.tick(), 30e3); setTimeout(() => this.tick(), 15e3);
  }
  all() { return this.store.config.health || {}; }
  mine(u) { const h = this.all()[u] || {}; return { profile: h.profile || null, plan: h.plan || null, log: h.log || {}, meds: h.meds || [], taken: h.taken || {}, apple: h.apple || {}, weights: h.weights || [], food: h.food || {}, reports: h.reports || {}, cheers: h.cheers || {} }; }
  put(u, patch) { const all = Object.assign({}, this.all()); all[u] = Object.assign({}, all[u] || {}, patch); this.store.saveConfig({ health: all }); }

  // ---------- what the pages need ----------
  view(u) {
    const m = this.mine(u), today = day(), wd = new Date().getDay();
    const plan = m.plan, td = plan && plan.week ? plan.week[wd] : null;
    const last7 = []; for (let i = 6; i >= 0; i--) { const d = day(Date.now() - i * 864e5); last7.push({ d, wd: new Date(Date.now() - i * 864e5).getDay(), log: m.log[d] || null, apple: m.apple[d] || null, planned: !!(plan && plan.week && day(plan.made) <= day(Date.now() - i * 864e5) && plan.week[new Date(Date.now() - i * 864e5).getDay()] && !plan.week[new Date(Date.now() - i * 864e5).getDay()].rest) }); }
    const medsToday = this.medsDue(m, today);
    const p = m.profile || {}, tt = this.totals(m, today);
    return { profile: m.profile, plan, today: { d: today, wd, workout: td, log: m.log[today] || null, apple: m.apple[today] || null, meds: medsToday, food: m.food[today] || [], totals: tt, glucose: this.gluSum(m, today) }, last7: last7.map((x) => Object.assign(x, { totals: this.totals(m, x.d) })), meds: m.meds, weights: m.weights.slice(-120),
      appleAt: (m.apple.at || 0), goals: GOALS, equip: EQUIP, ai: !!this.aiOk, targets: { kcal: p.kcalTarget, carbs: p.carbDay, carbMeal: p.carbMeal, sugar: p.sugarDay },
      sightings: this.sightingsFor(u), reports: Object.keys(m.reports).sort().reverse().slice(0, 14).map((k) => m.reports[k]), trend: this.trend(m),
      mail: { ready: this.mailReady(), you: this.email ? this.email(u) : '' }, vision: this.visionModel() };
  }
  medsDue(m, d) {
    const wd = new Date(d + 'T12:00:00').getDay(), out = [];
    (m.meds || []).forEach((x) => { if (x.days && x.days.length && x.days.indexOf(wd) < 0) return; (x.times || []).forEach((t) => out.push({ id: x.id, name: x.name, dose: x.dose, time: t, food: x.food, taken: ((m.taken[d] || {})[x.id + '@' + t]) || null })); });
    return out.sort((a, b) => (a.time < b.time ? -1 : 1));
  }

  // ---------- profile ----------
  setProfile(u, b) {
    b = Object.assign({}, this.mine(u).profile || {}, b);   // a form can save just its own fields
    const p = {
      name: clean(b.name, 40), age: num(b.age, 10, 110), sex: ['m', 'f', ''].indexOf(b.sex) >= 0 ? b.sex : '',
      heightIn: num(b.heightIn, 36, 96), weightLb: num(b.weightLb, 50, 700), goalLb: num(b.goalLb, 50, 700),
      goal: GOALS[b.goal] ? b.goal : 'fit', level: ['1', '2', '3', 1, 2, 3].indexOf(b.level) >= 0 ? Number(b.level) : 1,
      days: (Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => d >= 0 && d <= 6).filter((d, i, a) => a.indexOf(d) === i).sort(),
      minutes: num(b.minutes, 10, 120) || 30, equip: (Array.isArray(b.equip) ? b.equip : []).filter((e) => EQUIP.indexOf(e) >= 0),
      avoid: clean(b.avoid, 200), notes: clean(b.notes, 300),
      coach: ['nice', 'firm', 'mean'].indexOf(b.coach) >= 0 ? b.coach : 'nice',
      nudgeAt: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.nudgeAt || '') ? b.nudgeAt : '', nudgeEcho: Array.isArray(b.nudgeEcho) ? b.nudgeEcho.map(String).slice(0, 10) : [],
      stepGoal: num(b.stepGoal, 0, 50000) || 0,
      conditions: (Array.isArray(b.conditions) ? b.conditions : String(b.conditions || '').split(',')).map((x) => clean(x, 40)).filter(Boolean).slice(0, 12),
      kcalTarget: num(b.kcalTarget, 0, 10000) || 0, carbDay: num(b.carbDay, 0, 1000) || 0, carbMeal: num(b.carbMeal, 0, 500) || 0, sugarDay: num(b.sugarDay, 0, 500) || 0,
      glucoseLow: num(b.glucoseLow, 0, 400) || 0, glucoseHigh: num(b.glucoseHigh, 0, 600) || 0,
      reportAt: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.reportAt || '') ? b.reportAt : '', reportPush: b.reportPush !== false, reportMail: !!b.reportMail, reportEmail: clean(b.reportEmail, 120).replace(/[^\w.@+-]/g, ''),
      camFood: !!b.camFood, camIds: Array.isArray(b.camIds) ? b.camIds.map(String).slice(0, 10) : [],
    };
    if (!p.days.length) p.days = [1, 3, 5];
    if (p.equip.indexOf('none') < 0) p.equip.unshift('none');
    const m = this.mine(u), patch = { profile: p };
    if (p.weightLb && (!m.weights.length || m.weights[m.weights.length - 1].lb !== p.weightLb)) patch.weights = m.weights.concat([{ d: day(), lb: p.weightLb }]).slice(-400);
    this.put(u, patch); this.cheerWeight(u); return p;
  }
  addWeight(u, lb) { const v = num(lb, 50, 700); if (!v) throw new Error('Type your weight in pounds'); const m = this.mine(u); const w = m.weights.filter((x) => x.d !== day()).concat([{ d: day(), lb: v }]).slice(-400); const p = Object.assign({}, m.profile || {}, { weightLb: v }); this.put(u, { weights: w, profile: p }); this.cheerWeight(u); return w; }

  // ---------- the weekly plan ----------
  basicPlan(p, feel) {
    const lvl = Math.max(1, Math.min(3, (p.level || 1) + (feel === 'easy' ? 1 : feel === 'hard' ? -1 : 0)));
    const has = (e) => e.some((x) => p.equip.indexOf(x) >= 0 || (p.equip.indexOf('gym') >= 0 && x !== 'none'));
    const avoid = String(p.avoid || '').toLowerCase(), bad = (a) => a.some((part) => avoid.indexOf(part) >= 0);
    const pool = (cat) => LIB.filter((x) => x[2] === cat && has(x[1]) && x[3] <= lvl && !bad(x[4]));
    const sch = { strength: ['4', '6-8', 90], lose: ['3', '12', 45], fit: ['3', '10', 60], endurance: ['3', '15', 30], mobility: ['2', '45 sec', 20] }[p.goal] || ['3', '10', 60];
    const sets = lvl === 1 ? String(Math.max(2, Number(sch[0]) - 1)) : sch[0];
    const n = p.days.length, split = (SPLITS[Math.min(7, Math.max(1, n))] || SPLITS[3]).slice();
    if (p.goal === 'mobility') split.fill('mobility');
    const week = {}, used = {};
    for (let d = 0; d < 7; d++) week[d] = { rest: true, title: 'Rest day', focus: 'Rest or an easy walk', minutes: 0, exercises: [] };
    p.days.forEach((d, i) => {
      const key = split[i % split.length], f = FOCUS[key], ex = [];
      const per = Math.max(3, Math.min(7, Math.round((p.minutes - 10) / 5)));
      const cats = f[1].concat(f[1]).slice(0, per);
      cats.forEach((cat, j) => {
        const L = pool(cat); if (!L.length) return;
        used[cat] = (used[cat] || 0) + 1; const pick = L[(used[cat] + i + j) % L.length];
        if (ex.some((e) => e.name === pick[0])) return;
        const timed = cat === 'cardio' ? { sets: '1', reps: Math.max(5, Math.round(p.minutes / 4)) + ' min', rest: 0 } : cat === 'mobility' ? { sets: '2', reps: '45 sec', rest: 15 } : /plank|wall sit|hold/i.test(pick[0]) ? { sets, reps: (lvl * 15 + 15) + ' sec', rest: sch[2] } : { sets, reps: sch[1], rest: sch[2] };
        ex.push(Object.assign({ name: pick[0] }, timed));
      });
      if ((p.goal === 'lose' || p.goal === 'endurance') && key !== 'cardio' && key !== 'mobility') { const c = pool('cardio')[i % Math.max(1, pool('cardio').length)]; if (c) ex.push({ name: c[0], sets: '1', reps: '8 min', rest: 0, tip: 'Finisher — steady pace' }); }
      week[d] = { rest: false, title: f[0], focus: GOALS[p.goal], minutes: p.minutes, warmup: '5 min easy walk or marching in place, arm circles', cooldown: '3–5 min stretching', exercises: ex };
    });
    return { made: Date.now(), by: 'basic', week };
  }
  async aiPlan(p, feelSummary) {
    const model = this.llm && await this.llm.model(); if (!model) return null;
    const lib = LIB.filter((x) => x[1].some((e) => p.equip.indexOf(e) >= 0 || p.equip.indexOf('gym') >= 0)).map((x) => x[0]);
    const prompt = 'You are a careful personal trainer' + (p.coach === 'mean' ? ' with a blunt drill-sergeant attitude (put that attitude in the tips, but keep the plan safe)' : '') + '. Make a 7-day workout plan as JSON only.\n' +
      'Person: ' + [p.age && p.age + ' years old', p.sex === 'm' ? 'male' : p.sex === 'f' ? 'female' : '', p.heightIn && p.heightIn + ' in tall', p.weightLb && p.weightLb + ' lb', 'goal: ' + GOALS[p.goal], 'level ' + p.level + ' of 3'].filter(Boolean).join(', ') + '.\n' +
      'Workout days (0=Sunday): ' + p.days.join(', ') + '. Other days are rest days. About ' + p.minutes + ' minutes per workout.\n' +
      'Equipment: ' + p.equip.join(', ') + '. ' + (p.avoid ? 'Avoid anything hard on: ' + p.avoid + '. ' : '') + (p.notes ? 'Notes: ' + p.notes + '. ' : '') + (feelSummary ? 'Last week: ' + feelSummary + '. ' : '') + '\n' +
      'Use well-known exercise names, preferably from: ' + lib.join(', ') + '.\n' +
      'JSON shape: {"week":{"0":{"rest":true,"title":"Rest day"},"1":{"rest":false,"title":"Upper body","focus":"short phrase","minutes":30,"warmup":"text","cooldown":"text","exercises":[{"name":"Push-ups","sets":"3","reps":"10","rest":60,"tip":"short form cue"}]}, ... all 7 days "0".."6"}}';
    try {
      const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, format: 'json', keep_alive: '30m', options: { temperature: 0.4, num_predict: 2400 } }), signal: AbortSignal.timeout(180e3) });
      const j = JSON.parse((await r.json()).response || '{}'); const w = j.week || j; const week = {};
      for (let d = 0; d < 7; d++) {
        const x = w[d] || w[String(d)] || w[DAYS[d]] || w[DAYS[d].toLowerCase()];
        const want = p.days.indexOf(d) >= 0;
        if (!want) { week[d] = { rest: true, title: 'Rest day', focus: 'Rest or an easy walk', minutes: 0, exercises: [] }; continue; }
        const ex = (x && Array.isArray(x.exercises) ? x.exercises : []).map((e) => ({ name: clean(e.name, 60), sets: clean(e.sets, 10) || '3', reps: clean(e.reps, 20) || '10', rest: num(e.rest, 0, 300) || 45, tip: clean(e.tip, 120) })).filter((e) => e.name).slice(0, 10);
        if (ex.length < 2) return null;   // not a usable plan: use the basic one
        week[d] = { rest: false, title: clean(x.title, 40) || 'Workout', focus: clean(x.focus, 60), minutes: num(x.minutes, 5, 180) || p.minutes, warmup: clean(x.warmup, 160), cooldown: clean(x.cooldown, 160), exercises: ex };
      }
      this.aiOk = true; return { made: Date.now(), by: 'ai', model, week };
    } catch (e) { console.log('[health] AI plan failed, using the basic planner:', e.message); return null; }
  }
  feel(u) {
    const m = this.mine(u), c = { easy: 0, ok: 0, hard: 0, done: 0, missed: 0 };
    for (let i = 1; i <= 7; i++) { const t = Date.now() - i * 864e5, d = day(t), x = m.log[d]; const planned = m.plan && m.plan.week && m.plan.week[new Date(t).getDay()] && !m.plan.week[new Date(t).getDay()].rest;
      if (x && x.done) { c.done++; if (c[x.feel] != null) c[x.feel]++; } else if (planned) c.missed++; }
    const f = c.hard > c.easy && c.hard >= 2 ? 'hard' : c.easy > c.hard && c.easy >= 2 ? 'easy' : '';
    return { f, text: c.done || c.missed ? c.done + ' workouts done, ' + c.missed + ' missed, felt easy ' + c.easy + '×, hard ' + c.hard + '×' : '' };
  }
  async makePlan(u, useAi) {
    const p = this.mine(u).profile; if (!p) throw new Error('Fill in your stats first');
    const fl = this.feel(u);
    const plan = (useAi !== false && await this.aiPlan(p, fl.text)) || this.basicPlan(p, fl.f);
    this.put(u, { plan }); return plan;
  }

  // ---------- log ----------
  log(u, b) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(b.d || '') ? b.d : day(), m = this.mine(u), x = Object.assign({}, m.log[d] || {});
    if (b.ex != null) { x.ex = Object.assign({}, x.ex || {}); x.ex[Number(b.ex)] = !!b.on; }
    if (b.done != null) { x.done = !!b.done; if (x.done) x.at = Date.now(); }
    if (b.feel != null) x.feel = ['easy', 'ok', 'hard', ''].indexOf(b.feel) >= 0 ? b.feel : '';
    if (b.note != null) x.note = clean(b.note, 300);
    if (b.minutes != null) x.minutes = num(b.minutes, 0, 600);
    const plan = m.plan && m.plan.week && m.plan.week[new Date(d + 'T12:00:00').getDay()];
    if (b.done == null && plan && plan.exercises && x.ex && plan.exercises.length && plan.exercises.every((e, i) => x.ex[i])) { x.done = true; x.at = Date.now(); }
    const L = Object.assign({}, m.log, { [d]: x }); const keys = Object.keys(L).sort(); while (keys.length > 400) delete L[keys.shift()];
    this.put(u, { log: L }); return x;
  }

  // ---------- videos ----------
  async video(name) {
    name = clean(name, 80); if (!name) throw new Error('Which exercise?');
    const cache = this.store.config.healthVideos || {}, k = name.toLowerCase();
    if (cache[k] && Date.now() - cache[k].t < 30 * 864e5) return cache[k];
    let v = null;
    try {
      const r = await fetch(SEARCH + '/search?format=json&safesearch=1&language=en-US&categories=videos&q=' + encodeURIComponent('how to do ' + name + ' exercise proper form'), { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      const hit = (j.results || []).map((x) => ({ x, m: String(x.url || '').match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]{11})/) })).find((h) => h.m);
      if (hit) v = { id: hit.m[1], title: clean(hit.x.title, 120), t: Date.now() };
    } catch (e) { /* search not running */ }
    if (!v) return { id: null, search: 'https://www.youtube.com/results?search_query=' + encodeURIComponent('how to do ' + name + ' exercise') };
    this.store.saveConfig({ healthVideos: Object.assign({}, cache, { [k]: v }) });
    return v;
  }

  // ---------- medicines ----------
  setMed(u, b) {
    const m = this.mine(u), id = clean(b.id, 20) || Date.now().toString(36);
    if (b.remove) { this.put(u, { meds: m.meds.filter((x) => x.id !== id) }); return null; }
    const times = (Array.isArray(b.times) ? b.times : String(b.times || '').split(/[ ,]+/)).map((t) => String(t).trim()).filter((t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t)).map((t) => t.padStart(5, '0')).slice(0, 8);
    if (!clean(b.name)) throw new Error('Type the medicine’s name');
    if (!times.length) throw new Error('Add at least one time, like 08:00');
    const med = { id, name: clean(b.name, 60), dose: clean(b.dose, 40), times, days: (Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => d >= 0 && d <= 6), food: !!b.food,
      notify: b.notify !== false, echo: Array.isArray(b.echo) ? b.echo.map(String).slice(0, 10) : [], again: b.again !== false, notes: clean(b.notes, 200) };
    this.put(u, { meds: m.meds.filter((x) => x.id !== id).concat([med]) }); return med;
  }
  take(u, b) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(b.d || '') ? b.d : day(), m = this.mine(u), k = clean(b.id, 20) + '@' + clean(b.time, 5);
    const t = Object.assign({}, m.taken), x = Object.assign({}, t[d] || {});
    if (b.undo) delete x[k]; else x[k] = { at: Date.now(), skip: !!b.skip };
    t[d] = x; const keys = Object.keys(t).sort(); while (keys.length > 120) delete t[keys.shift()];
    this.put(u, { taken: t }); return x[k] || null;
  }
  tick() {
    const now = new Date(), d = day(), hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const all = this.all();
    Object.keys(all).forEach((u) => {
      const m = this.mine(u);
      this.medsDue(m, d).forEach((x) => {
        if (x.taken) return;
        const med = m.meds.find((y) => y.id === x.id) || {};
        const due = new Date(d + 'T' + x.time + ':00').getTime(), late = Date.now() - due;
        [[0, 'Time for ' + x.name + (x.dose ? ' (' + x.dose + ')' : '') + (x.food ? ' — with food' : '')], [30 * 60e3, 'Reminder: ' + x.name + ' hasn’t been marked as taken yet']].forEach(([at, text], i) => {
          if (i === 1 && med.again === false) return;
          const key = u + '|' + d + '|' + x.id + '@' + x.time + '|' + i;
          if (late < at || late > at + 10 * 60e3 || this.fired[key]) return;
          this.fired[key] = 1;
          if (med.notify !== false && this.notify) try { this.notify.send(null, 'medicine', { name: text, open: 'health', t: Date.now() }, u); } catch (e) { console.log('[health] notify', e.message); }
          if (med.echo && med.echo.length && this.announce) this.announce(text, med.echo).catch((e) => console.log('[health] announce', e.message));
          console.log('[health] medicine reminder for', u + ':', x.name, x.time, i ? '(again)' : '');
        });
      });
    });
    Object.keys(all).forEach((u) => {   // daily report at the chosen time
      const p = (all[u] || {}).profile; if (!p || !p.reportAt || p.reportAt !== hm) return;
      const key = u + '|' + d + '|report'; if (this.fired[key]) return; this.fired[key] = 1;
      this.sendReport(u, d).catch((e) => console.log('[health] report', e.message));
    });
    Object.keys(all).forEach((u) => {   // workout nudge at the chosen time, only if today's workout isn't started
      const m = this.mine(u), p = m.profile; if (!p || !p.nudgeAt || p.nudgeAt !== hm) return;
      const td = m.plan && m.plan.week && m.plan.week[now.getDay()], lg = m.log[d] || {}, key = u + '|' + d + '|nudge';
      if (this.fired[key]) return; this.fired[key] = 1;
      const st = (m.apple[d] || {}).steps, tone = p.coach || 'nice'; let text = '';
      if (td && !td.rest && !lg.done && !(lg.ex && Object.keys(lg.ex).some((k) => lg.ex[k]))) text = pick(COACH[tone]);
      else if (p.stepGoal && st != null && st < p.stepGoal) text = STEPS[tone](Math.round(st), p.stepGoal);
      if (!text) return;
      if (this.notify) try { this.notify.send(null, 'coach', { name: text, open: 'health', t: Date.now() }, u); } catch (e) { /* no push */ }
      if (p.nudgeEcho && p.nudgeEcho.length && this.announce) this.announce(text, p.nudgeEcho).catch(() => {});
    });
    if (Object.keys(this.fired).length > 2000) this.fired = {};
  }

  coachLine(u, what) { const p = this.mine(u).profile || {}; return pick(COACH[p.coach || 'nice']); }

  // ---------- Apple Health (sent by the iPhone app) ----------
  apple(u, b) {
    const m = this.mine(u), A = Object.assign({}, m.apple), days = Array.isArray(b.days) ? b.days : [b];
    days.slice(0, 60).forEach((x) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(x.d || '')) return;
      A[x.d] = { steps: num(x.steps, 0, 200000), kcal: num(x.kcal, 0, 20000), exMin: num(x.exMin, 0, 1440), standH: num(x.standH, 0, 24), restHr: num(x.restHr, 20, 250), avgHr: num(x.avgHr, 20, 250),
        sleepH: num(x.sleepH, 0, 24), weightLb: num(x.weightLb, 50, 700), miles: num(x.miles, 0, 500),
        workouts: (Array.isArray(x.workouts) ? x.workouts : []).slice(0, 20).map((w) => ({ type: clean(w.type, 40), min: num(w.min, 0, 1440), kcal: num(w.kcal, 0, 20000) })),
        glucose: (Array.isArray(x.glucose) ? x.glucose : []).slice(-400).map((g) => ({ t: Number(g.t) || 0, mg: num(g.mg, 10, 700) })).filter((g) => g.t && g.mg) };
    });
    A.at = Date.now(); const keys = Object.keys(A).filter((k) => k !== 'at').sort(); while (keys.length > 400) delete A[keys.shift()];
    const patch = { apple: A }, lastW = days.map((x) => num(x.weightLb, 50, 700)).filter(Boolean).pop();
    if (lastW) { const w = m.weights.filter((x) => x.d !== day()).concat([{ d: day(), lb: lastW }]).slice(-400); patch.weights = w; }
    this.put(u, patch); this.checkGlucose(u); if (lastW) this.cheerWeight(u); return { ok: true, days: days.length };
  }
  gluSum(m, d) {
    const g = ((m.apple[d] || {}).glucose) || []; if (!g.length) return null; const p = m.profile || {}, lo = p.glucoseLow || 70, hi = p.glucoseHigh || 180;
    const v = g.map((x) => x.mg); return { n: v.length, avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length), max: Math.max.apply(null, v), min: Math.min.apply(null, v), inRange: Math.round(v.filter((x) => x >= lo && x <= hi).length / v.length * 100), last: g[g.length - 1] };
  }
  checkGlucose(u) {
    const m = this.mine(u), p = m.profile || {}, d = day(), g = ((m.apple[d] || {}).glucose) || []; if (!g.length) return;
    const last = g[g.length - 1]; if (Date.now() - last.t > 45 * 60e3) return;
    const kind = p.glucoseLow && last.mg < p.glucoseLow ? 'low' : p.glucoseHigh && last.mg > p.glucoseHigh ? 'high' : ''; if (!kind) return;
    const key = u + '|glu|' + kind; if (Date.now() - (this.fired[key] || 0) < 2 * 3600e3) return; this.fired[key] = Date.now();
    const text = kind === 'low' ? 'Low glucose reading: ' + last.mg + ' mg/dL. Follow the plan your doctor gave you for lows.' : 'High glucose reading: ' + last.mg + ' mg/dL (your high is ' + p.glucoseHigh + ').' + this.lastFoodNote(m);
    this.push(u, 'healthwarn', text);
  }
  lastFoodNote(m) { const f = (m.food[day()] || []).filter((x) => Date.now() - x.t < 3 * 3600e3); return f.length ? ' You logged ' + f.map((x) => x.name).slice(-3).join(', ') + ' in the last few hours.' : ''; }
  push(u, group, text) { if (this.notify) try { this.notify.send(null, group, { name: text, open: 'health', t: Date.now() }, u); } catch (e) { console.log('[health] push', e.message); } }

  // ---------- food ----------
  totals(m, d) {
    const t = { kcal: 0, carbs: 0, sugar: 0, protein: 0, fat: 0, n: 0, unknown: 0 };
    (m.food[d] || []).forEach((x) => { t.n++; if (x.total.kcal == null) t.unknown++; ['kcal', 'carbs', 'sugar', 'protein', 'fat'].forEach((k) => { t[k] += x.total[k] || 0; }); });
    Object.keys(t).forEach((k) => { t[k] = Math.round(t[k]); }); return t;
  }
  async addFood(u, b, by) {
    if (!this.mine(u).profile) this.setProfile(u, {});   // logging food doesn't need stats first
    const m = this.mine(u);
    let items;
    if (b.barcode) { const it = await this.food.barcode(b.barcode), q = num(b.qty, 0.1, 50) || 1; items = [{ qty: q, name: it.name, brand: it.brand, serving: it.serving, total: Object.fromEntries(Object.entries(it.per).map(([k, v]) => [k, v == null ? null : Math.round(v * q * 10) / 10])), src: 'off', code: it.code }]; }
    else if (b.item) items = [b.item];
    else { if (!clean(b.text)) throw new Error('Type what you ate'); items = await this.food.parse(b.text); }
    if (!items.length) throw new Error('I couldn’t tell what food that was');
    const t = Number(b.t) || Date.now(), d = day(t);
    const add = items.map((x, i) => ({ id: (t + i).toString(36) + Math.random().toString(36).slice(2, 5), t, qty: num(x.qty, 0.05, 100) || 1, name: clean(x.name, 80), brand: clean(x.brand, 40), serving: clean(x.serving, 40),
      total: { kcal: num(x.total.kcal, 0, 20000), carbs: num(x.total.carbs, 0, 2000), sugar: num(x.total.sugar, 0, 2000), protein: num(x.total.protein, 0, 1000), fat: num(x.total.fat, 0, 1000) }, src: x.src || 'manual', by: by || 'typed', pic: b.pic || null }));
    const F = Object.assign({}, m.food); F[d] = (F[d] || []).concat(add); const ks = Object.keys(F).sort(); while (ks.length > 400) delete F[ks.shift()];
    this.put(u, { food: F }); this.checkFood(u, d);
    return add;
  }
  dayView(u, d) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) throw new Error('Which day?'); const m = this.mine(u); return { d, list: m.food[d] || [], totals: this.totals(m, d) }; }
  editFood(u, b) {
    const m = this.mine(u), d = /^\d{4}-\d{2}-\d{2}$/.test(b.d || '') ? b.d : day(), F = Object.assign({}, m.food), list = (F[d] || []).slice(), i = list.findIndex((x) => x.id === b.id);
    if (i < 0) throw new Error('That food entry is gone');
    if (b.remove) list.splice(i, 1);
    else { const x = Object.assign({}, list[i]), q = num(b.qty, 0.05, 100); if (q && q !== x.qty) { const f = q / x.qty; x.total = Object.fromEntries(Object.entries(x.total).map(([k, v]) => [k, v == null ? null : Math.round(v * f * 10) / 10])); x.qty = q; }
      if (b.total) ['kcal', 'carbs', 'sugar', 'protein', 'fat'].forEach((k) => { if (b.total[k] !== undefined && b.total[k] !== '') x.total[k] = num(b.total[k], 0, 20000); });
      if (b.name) x.name = clean(b.name, 80); list[i] = x; }
    F[d] = list; this.put(u, { food: F }); return list;
  }
  checkFood(u, d) {
    if (d !== day()) return;
    const m = this.mine(u), p = m.profile || {}, list = m.food[d] || [], tt = this.totals(m, d), tone = p.coach || 'nice', w = [];
    const meal = Math.round(list.filter((x) => Date.now() - x.t < 90 * 60e3).reduce((a, x) => a + (x.total.carbs || 0), 0));
    const cond = (p.conditions || []).find((c) => /diabet|pre-?diab|insulin/i.test(c));
    if (p.carbMeal && meal > p.carbMeal) w.push(['meal', meal + ' g carbs in this meal — your meal limit is ' + p.carbMeal + ' g']);
    if (p.carbDay && tt.carbs > p.carbDay) w.push(['carbs', tt.carbs + ' g carbs today — over your ' + p.carbDay + ' g']);
    if (p.sugarDay && tt.sugar > p.sugarDay) w.push(['sugar', tt.sugar + ' g sugar today — over your ' + p.sugarDay + ' g']);
    if (p.kcalTarget && tt.kcal > p.kcalTarget) w.push(['kcal', tt.kcal + ' calories today — over your ' + p.kcalTarget]);
    const fresh = w.filter((x) => { const k = u + '|' + d + '|over|' + x[0]; if (x[0] === 'meal') { if (Date.now() - (this.fired[k] || 0) < 90 * 60e3) return false; } else if (this.fired[k]) return false; this.fired[k] = Date.now(); return true; });
    if (!fresh.length) return;
    const lead = { nice: 'Heads up: ', firm: 'Over the limit: ', mean: ['Put. The fork. Down. ', 'Really? ', 'Congratulations, you blew it: '][Math.floor(Math.random() * 3)] }[tone];
    this.push(u, 'healthwarn', lead + fresh.map((x) => x[1]).join('; ') + '.' + (cond ? ' (You listed ' + cond + '.)' : '') + (tone === 'mean' ? ' Go take a walk.' : ''));
  }

  // ---------- weight trend + cheering ----------
  trend(m) {
    const w = m.weights; if (!w.length) return null; const p = m.profile || {}, now = w[w.length - 1].lb, start = w[0].lb;
    const back = w.filter((x) => Date.parse(x.d) >= Date.now() - 28 * 864e5)[0] || w[0], days = Math.max(1, (Date.parse(w[w.length - 1].d) - Date.parse(back.d)) / 864e5);
    const perWeek = days >= 6 ? Math.round((now - back.lb) / days * 7 * 10) / 10 : null, toGo = p.goalLb ? Math.round((now - p.goalLb) * 10) / 10 : null;
    const weeks = perWeek && toGo && (toGo > 0 ? perWeek < 0 : perWeek > 0) ? Math.round(Math.abs(toGo / perWeek)) : null;
    return { now, start, change: Math.round((now - start) * 10) / 10, perWeek, toGo, weeks };
  }
  cheerWeight(u) {
    const m = this.mine(u), p = m.profile || {}, t = this.trend(m); if (!t || !p.goalLb || m.weights.length < 2) return;
    const lost = p.goalLb < t.start ? t.start - t.now : t.now - t.start, step = Math.floor(lost / 5) * 5; if (step < 5) return;
    if ((m.cheers.weight || 0) >= step) return;
    this.put(u, { cheers: Object.assign({}, m.cheers, { weight: step }) });
    const tone = p.coach || 'nice', togo = Math.abs(Math.round(t.now - p.goalLb));
    const txt = { nice: '🎉 ' + step + ' lb down! ' + togo + ' lb to your goal. Keep going!', firm: step + ' lb down. ' + togo + ' to go. Don’t stop now.', mean: step + ' lb gone. Fine. Good job. Don’t let it go to your head — ' + togo + ' lb to go, soldier.' }[tone];
    this.push(u, 'coach', txt);
  }

  // ---------- daily report ----------
  report(u, d) {
    const m = this.mine(u), p = m.profile || {}, tt = this.totals(m, d), a = m.apple[d] || {}, lg = m.log[d] || {}, wd = new Date(d + 'T12:00:00').getDay();
    const plan = m.plan && m.plan.week && m.plan.week[wd], meds = this.medsDue(m, d), g = this.gluSum(m, d), tr = this.trend(m), tone = p.coach || 'nice', L = [];
    const over = (v, lim) => (lim ? (v > lim ? ' (over your ' + lim + ')' : ' (under your ' + lim + ')') : '');
    if (tt.n) L.push(['Food', tt.kcal + ' cal' + over(tt.kcal, p.kcalTarget) + ' · ' + tt.carbs + ' g carbs' + over(tt.carbs, p.carbDay) + ' · ' + tt.sugar + ' g sugar' + over(tt.sugar, p.sugarDay) + ' · ' + tt.protein + ' g protein' + (tt.unknown ? ' · ' + tt.unknown + ' item(s) without numbers' : '')]);
    else L.push(['Food', 'Nothing logged']);
    const cam = (m.food[d] || []).filter((x) => x.by === 'camera'); if (cam.length) L.push(['Seen on camera', cam.map((x) => x.name).join(', ')]);
    const sweet = (m.food[d] || []).filter((x) => (x.total.sugar || 0) >= 15); if (sweet.length) L.push(['Sweets', sweet.map((x) => x.name + ' (' + Math.round(x.total.sugar) + ' g sugar)').join(', ')]);
    if (plan && !plan.rest) L.push(['Workout', lg.done ? 'Done — ' + plan.title + (lg.feel ? ', felt ' + lg.feel : '') : 'Not done — ' + plan.title]); else L.push(['Workout', 'Rest day']);
    if (a.steps != null) L.push(['Steps', Math.round(a.steps).toLocaleString('en-US') + (p.stepGoal ? (a.steps >= p.stepGoal ? ' (goal reached)' : ' of ' + p.stepGoal) : '')]);
    if (a.sleepH != null) L.push(['Sleep', a.sleepH + ' h']);
    if (meds.length) { const miss = meds.filter((x) => !x.taken || x.taken.skip); L.push(['Medicines', miss.length ? 'Not taken: ' + miss.map((x) => x.name + ' at ' + x.time).join(', ') : 'All ' + meds.length + ' taken']); }
    if (g) L.push(['Glucose', 'avg ' + g.avg + ', high ' + g.max + ', low ' + g.min + ' mg/dL · ' + g.inRange + '% in range']);
    if (tr) L.push(['Weight', tr.now + ' lb' + (tr.change ? ' (' + (tr.change > 0 ? '+' : '') + tr.change + ' since you started)' : '') + (tr.toGo != null ? ' · ' + Math.abs(tr.toGo) + ' lb to goal' : '') + (tr.weeks ? ' · about ' + tr.weeks + ' weeks at this pace' : '')]);
    let streak = 0; for (let i = 0; i < 60; i++) { const dd = day(Date.parse(d + 'T12:00:00') - i * 864e5), w2 = m.plan && m.plan.week && m.plan.week[new Date(dd + 'T12:00:00').getDay()]; if (!w2 || w2.rest) continue; if ((m.log[dd] || {}).done) streak++; else if (i) break; }
    if (streak > 1) L.push(['Streak', streak + ' workouts in a row']);
    const bad = [], good = [];
    if (p.carbDay && tt.carbs > p.carbDay) bad.push('carbs'); if (p.sugarDay && tt.sugar > p.sugarDay) bad.push('sugar'); if (p.kcalTarget && tt.kcal > p.kcalTarget) bad.push('calories');
    if (plan && !plan.rest && !lg.done) bad.push('workout'); if (meds.some((x) => !x.taken)) bad.push('medicine');
    if (lg.done) good.push('workout'); if (p.stepGoal && a.steps >= p.stepGoal) good.push('steps'); if (tt.n && !bad.some((x) => /carbs|sugar|calories/.test(x))) good.push('food');
    const intro = {
      nice: bad.length ? 'Good effort today. Watch: ' + bad.join(', ') + '. Tomorrow is a fresh start.' : 'Great day — ' + (good.join(', ') || 'keep it up') + '. Proud of you.',
      firm: bad.length ? 'Not your best: ' + bad.join(', ') + '. Fix it tomorrow.' : 'Solid day. ' + (good.join(', ') || 'Keep going') + '. Do it again tomorrow.',
      mean: bad.length ? (bad.indexOf('workout') >= 0 ? 'You skipped your workout. ' : '') + (cam.length ? 'I saw you eat ' + cam[0].name.toLowerCase() + '. ' : sweet.length ? 'You ate ' + sweet[0].name.toLowerCase() + '. ' : '') + (bad.indexOf('medicine') >= 0 ? 'And did you take your medication? No. ' : '') + 'Problems today: ' + bad.join(', ') + '. Tomorrow, get your butt moving.' : 'Fine. You actually did it today. Don’t get comfortable.',
    }[tone];
    return { d, at: Date.now(), intro, lines: L, conditions: p.conditions || [] };
  }
  reportHtml(r, name) {
    const e = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    return '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:auto;color:#1b1f2a"><h2 style="margin:0 0 4px">Your Valu Dash health report</h2><p style="color:#667;margin:0 0 14px">' + e(new Date(r.d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })) + (name ? ' · ' + e(name) : '') + '</p>' +
      '<p style="font-size:16px;background:#f3f0ff;border-radius:12px;padding:12px 14px">' + e(r.intro) + '</p><table style="border-collapse:collapse;width:100%">' + r.lines.map((l) => '<tr><td style="padding:7px 8px;border-top:1px solid #eee;color:#667;white-space:nowrap;vertical-align:top">' + e(l[0]) + '</td><td style="padding:7px 8px;border-top:1px solid #eee">' + e(l[1]) + '</td></tr>').join('') +
      '</table><p style="color:#999;font-size:12px;margin-top:16px">Estimates from what you logged, your camera and Apple Health. Not medical advice. Change the time or turn this off on the Health page → Report.</p></div>';
  }
  async sendReport(u, d, why) {
    const m = this.mine(u), p = m.profile || {}; d = d || day(); const r = this.report(u, d);
    const R = Object.assign({}, m.reports, { [d]: r }); const ks = Object.keys(R).sort(); while (ks.length > 60) delete R[ks.shift()]; this.put(u, { reports: R });
    const out = { report: r, push: false, mail: null };
    if (p.reportPush !== false || why === 'now') { this.push(u, 'healthreport', r.intro); out.push = true; }
    const to = p.reportEmail || (this.email && this.email(u));
    if ((p.reportMail || why === 'mail') && to) {
      try { await mail.send(this.store.config.mail, { to, subject: 'Your health report — ' + new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), text: r.intro + '\n\n' + r.lines.map((l) => l[0] + ': ' + l[1]).join('\n'), html: this.reportHtml(r, p.name) }); out.mail = 'sent to ' + to; }
      catch (e) { out.mail = 'failed: ' + e.message; console.log('[health] report email', e.message); }
    }
    return out;
  }
  mailReady() { const c = this.store.config.mail || {}; return !!(c.host && c.user && c.pass); }
  setMail(b) {
    const old = this.store.config.mail || {};
    const c = { host: clean(b.host, 120), port: Number(b.port) || 465, user: clean(b.user, 120), pass: b.pass ? String(b.pass).slice(0, 200) : old.pass, from: clean(b.from, 120) };
    this.store.saveConfig({ mail: c }); return { host: c.host, port: c.port, user: c.user, from: c.from, hasPass: !!c.pass };
  }
  mailInfo() { const c = this.store.config.mail || {}; return { host: c.host || '', port: c.port || 465, user: c.user || '', from: c.from || '', hasPass: !!c.pass }; }

  // ---------- kitchen camera: what is someone eating? ----------
  visionModel() { if (this.visionOk === undefined && !this.visChecking && this.llm) { this.visChecking = true; this.visionCheck().then(() => { this.visChecking = false; }); } const c = this.store.config.healthCfg || {}; return { model: c.visionModel || 'qwen2.5vl:7b', ok: !!this.visionOk, err: this.visionErr || '' }; }
  async visionCheck() {
    try { const r = await fetch(this.llm.url() + '/api/tags', { signal: AbortSignal.timeout(5000) }); const j = await r.json(), want = this.visionModel().model;
      this.visionOk = (j.models || []).some((x) => x.name === want || x.name === want + ':latest' || x.model === want); this.visionErr = this.visionOk ? '' : 'Not installed'; }
    catch (e) { this.visionOk = false; this.visionErr = 'AI server not reachable'; }
    return this.visionModel();
  }
  async visionInstall() {
    const model = this.visionModel().model; this.visionErr = 'Downloading…';
    fetch(this.llm.url() + '/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: model, stream: false }), signal: AbortSignal.timeout(3600e3) })
      .then((r) => r.json()).then(() => this.visionCheck()).catch((e) => { this.visionErr = 'Download failed: ' + e.message; });
    return this.visionModel();
  }
  watchers(cam) { const all = this.all(); return Object.keys(all).filter((u) => { const p = (all[u] || {}).profile; return p && p.camFood && (p.camIds || []).indexOf(cam) >= 0; }); }
  async onCamEvent(e) {
    if (!e || e.group !== 'person' || !e.cam) return;
    const who = this.watchers(e.cam); if (!who.length || this.camBusy[e.cam] || Date.now() - (this.camLast || {})[e.cam] < 120e3) return;
    if (this.visionOk === undefined) await this.visionCheck(); if (!this.visionOk) return;
    this.camBusy[e.cam] = true; this.camLast = Object.assign({}, this.camLast, { [e.cam]: Date.now() });
    try {
      const snap = await this.snapshot(e.cam); if (!snap || !snap.buf) return;
      const prompt = 'Look at this home camera picture. Is a person eating or drinking something right now (food in hand, at mouth, or drinking from a cup/bottle/carton)? ' +
        'If yes, name each food or drink, the brand if a label is readable, and how much (count or size). Reply with JSON only: {"eating":true,"items":[{"name":"orange juice","brand":"Tropicana","qty":1,"serving":"glass"}],"sure":0.0-1.0}. If not eating: {"eating":false,"items":[]}';
      const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.visionModel().model, prompt, images: [snap.buf.toString('base64')], stream: false, format: 'json', keep_alive: '10m', options: { temperature: 0.1, num_predict: 300 } }), signal: AbortSignal.timeout(120e3) });
      const j = JSON.parse((await r.json()).response || '{}');
      if (!j.eating || !Array.isArray(j.items) || !j.items.length || (j.sure != null && j.sure < 0.45)) return;
      const items = []; for (const x of j.items.slice(0, 4)) { const it = await this.food.item(num(x.qty, 0.1, 20) || 1, clean(x.name, 60), clean(x.brand, 40)); items.push(it || { qty: num(x.qty, 0.1, 20) || 1, name: clean(x.name, 60), brand: clean(x.brand, 40), serving: clean(x.serving, 30), total: { kcal: null, carbs: null, sugar: null, protein: null, fat: null }, src: 'unknown' }); }
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      fs.mkdirSync(this.picDir, { recursive: true }); fs.writeFileSync(path.join(this.picDir, id + '.jpg'), snap.buf);
      const sg = { id, t: Date.now(), cam: e.cam, camName: this.camName ? this.camName(e.cam) : e.cam, items, who, claimed: null, no: [] };
      this.store.saveConfig({ healthSightings: [sg].concat(this.store.config.healthSightings || []).filter((x) => Date.now() - x.t < 2 * 864e5).slice(0, 60) });
      this.cleanPics();
      const what = items.map((x) => (x.qty !== 1 ? x.qty + ' ' : '') + (x.brand ? x.brand + ' ' : '') + x.name).join(', '), carbs = items.reduce((a, x) => a + (x.total.carbs || 0), 0);
      who.forEach((u) => this.push(u, 'foodseen', 'Seen in ' + sg.camName + ': ' + what + (carbs ? ' (~' + Math.round(carbs) + ' g carbs)' : '') + (who.length > 1 ? '. Was that you?' : '. Tap to confirm.')));
      console.log('[health] camera saw eating on', sg.camName + ':', what);
    } catch (err) { console.log('[health] camera food check', err.message); }
    finally { this.camBusy[e.cam] = false; }
  }
  cleanPics() { try { fs.readdirSync(this.picDir).forEach((f) => { const p = path.join(this.picDir, f); if (Date.now() - fs.statSync(p).mtimeMs > 2 * 864e5) fs.unlinkSync(p); }); } catch (e) { /* none */ } }
  sightingsFor(u) { return (this.store.config.healthSightings || []).filter((x) => !x.claimed && x.who.indexOf(u) >= 0 && x.no.indexOf(u) < 0 && Date.now() - x.t < 864e5); }
  canSeePic(u, id) { const s = (this.store.config.healthSightings || []).find((x) => x.id === id); return !!s && (s.who.indexOf(u) >= 0) && /^[a-z0-9]+$/.test(id); }
  async claim(u, b) {
    const L = (this.store.config.healthSightings || []).slice(), i = L.findIndex((x) => x.id === b.id); if (i < 0) throw new Error('That one is gone');
    const s = Object.assign({}, L[i]); if (s.who.indexOf(u) < 0) throw new Error('Not yours');
    if (!b.yes) { s.no = s.no.concat([u]); L[i] = s; this.store.saveConfig({ healthSightings: L }); return { ok: true }; }
    if (s.claimed) throw new Error('Someone already said that was them');
    s.claimed = u; L[i] = s; this.store.saveConfig({ healthSightings: L });
    const items = Array.isArray(b.items) && b.items.length ? b.items : s.items;
    const out = []; for (const it of items) out.push.apply(out, await this.addFood(u, { item: it, t: s.t, pic: s.id }, 'camera'));
    return { added: out };
  }
}
module.exports = { Health, COACH, GOALS, EQUIP, day };
