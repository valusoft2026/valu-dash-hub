'use strict';
// Food & nutrition (0.7.239): turn "two slices of pizza and a Tropicana orange juice" into items with calories, carbs,
// sugar, protein and fat. Order: the hub's own table of common foods → Open Food Facts (free, packaged foods, barcodes) →
// the hub's AI estimating → unknown (the person fills it in). Numbers are estimates.
const OFF = 'https://world.openfoodfacts.org';
const UA = 'ValuDash/1.0 (self-hosted smart home; https://github.com/valusoft2026/valu-dash-hub)';

// name (regex), serving text, kcal, carbs g, sugar g, protein g, fat g
const TABLE = [
  ['banana', '1 medium', 105, 27, 14, 1.3, 0.4], ['apple', '1 medium', 95, 25, 19, 0.5, 0.3], ['orange', '1 medium', 62, 15, 12, 1.2, 0.2], ['grapes?', '1 cup', 104, 27, 23, 1.1, 0.2],
  ['strawberr(y|ies)', '1 cup', 49, 12, 7, 1, 0.5], ['blueberr(y|ies)', '1 cup', 84, 21, 15, 1.1, 0.5], ['watermelon', '1 cup', 46, 12, 9, 0.9, 0.2], ['peach', '1 medium', 59, 14, 13, 1.4, 0.4],
  ['orange juice|oj', '1 cup (8 oz)', 112, 26, 21, 1.7, 0.5], ['apple juice', '1 cup (8 oz)', 114, 28, 24, 0.2, 0.3], ['(whole )?milk', '1 cup', 149, 12, 12, 8, 8], ['skim milk', '1 cup', 83, 12, 12, 8, 0.2],
  ['(coca[- ]?cola|coke|pepsi|soda|pop)', '12 oz can', 140, 39, 39, 0, 0], ['diet (coke|soda|pepsi)|coke zero', '12 oz can', 0, 0, 0, 0, 0], ['sweet tea', '16 oz', 180, 45, 44, 0, 0], ['beer', '12 oz', 153, 13, 0, 1.6, 0],
  ['coffee', '1 cup black', 2, 0, 0, 0.3, 0], ['latte', '16 oz', 190, 18, 17, 13, 7], ['(energy drink|red ?bull|monster)', '1 can', 110, 28, 27, 0, 0], ['gatorade|sports drink', '20 oz', 140, 36, 34, 0, 0], ['water', '1 cup', 0, 0, 0, 0, 0],
  ['eggs?', '1 large', 72, 0.4, 0.2, 6.3, 4.8], ['bacon', '1 slice', 43, 0.1, 0, 3, 3.3], ['sausage', '1 link', 85, 0.5, 0, 4.5, 7], ['pancakes?', '1 medium', 175, 22, 5, 5, 7], ['waffles?', '1 waffle', 218, 25, 4, 6, 11],
  ['toast|(slice of )?bread', '1 slice', 79, 15, 1.5, 2.7, 1], ['bagel', '1 bagel', 277, 55, 9, 11, 1.4], ['oatmeal', '1 cup cooked', 166, 28, 1, 6, 3.6], ['cereal', '1 cup', 150, 33, 12, 3, 1], ['yogurt', '1 cup', 150, 17, 17, 9, 4],
  ['pizza', '1 slice', 285, 36, 3.8, 12, 10], ['burger|hamburger|cheeseburger', '1 burger', 540, 40, 9, 30, 27], ['hot ?dog', '1 with bun', 290, 24, 4, 11, 17], ['(french )?fries', 'medium', 365, 48, 0.3, 4, 17],
  ['sandwich', '1 sandwich', 350, 35, 5, 18, 14], ['taco', '1 taco', 170, 13, 1, 8, 10], ['burrito', '1 burrito', 430, 50, 3, 20, 16], ['chicken (breast|grilled)', '4 oz', 187, 0, 0, 35, 4], ['fried chicken', '1 piece', 320, 11, 0, 25, 19],
  ['steak', '6 oz', 410, 0, 0, 46, 24], ['salmon|fish', '4 oz', 233, 0, 0, 25, 14], ['rice', '1 cup cooked', 205, 45, 0.1, 4.3, 0.4], ['pasta|spaghetti|noodles', '1 cup cooked', 221, 43, 0.8, 8, 1.3],
  ['mac(aroni)? (and|&|n) cheese', '1 cup', 310, 36, 5, 12, 13], ['mashed potato(es)?', '1 cup', 237, 35, 3, 4, 9], ['baked potato|potato', '1 medium', 161, 37, 2, 4.3, 0.2], ['salad', '1 bowl, no dressing', 35, 7, 3, 2, 0.3],
  ['soup', '1 cup', 120, 15, 3, 6, 4], ['peanut butter', '2 tbsp', 188, 7, 3, 8, 16], ['pb ?(and|&) ?j|peanut butter (and|&) jelly', '1 sandwich', 380, 48, 20, 13, 16], ['cheese', '1 oz slice', 113, 0.4, 0.1, 7, 9],
  ['crackers', '5 crackers', 80, 10, 1, 1, 4], ['(potato )?chips', '1 oz bag', 152, 15, 0.1, 2, 10], ['popcorn', '3 cups', 93, 19, 0.2, 3, 1], ['pretzels', '1 oz', 108, 23, 0.8, 3, 0.8], ['nuts|almonds|peanuts', '1 oz', 165, 6, 1.2, 6, 14],
  ['(sugar |chocolate chip )?cookies?', '1 cookie', 150, 20, 11, 1.5, 7], ['(slice of )?cake|cupcake', '1 slice', 350, 50, 36, 4, 15], ['(slice of )?pie', '1 slice', 320, 45, 22, 3, 15], ['brownies?', '1 brownie', 230, 36, 21, 3, 9],
  ['donuts?|doughnuts?', '1 glazed', 240, 31, 13, 4, 11], ['muffins?', '1 muffin', 400, 55, 30, 6, 18], ['ice cream', '1 cup', 273, 31, 28, 4.6, 14.5], ['candy bar|snickers|chocolate bar', '1 bar', 250, 33, 27, 4, 12],
  ['candy|gummies|skittles|m&ms?', '1 pack', 230, 45, 40, 0.5, 5], ['granola bar|protein bar', '1 bar', 190, 25, 12, 7, 7], ['smoothie', '16 oz', 290, 60, 48, 4, 2], ['pop[- ]?tarts?', '1 pastry', 200, 37, 17, 2, 5],
];
const NUMW = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, half: 0.5, couple: 2, few: 3, some: 1, several: 3 };
const r1 = (v) => (v == null || !isFinite(v) ? null : Math.round(v * 10) / 10);

function fromTable(name) {
  const n = String(name || '').toLowerCase();
  let best = null, bl = 0;
  for (const t of TABLE) { const m = n.match(new RegExp('\\b(' + t[0] + ')\\b')); if (m && m[0].length > bl) { best = t; bl = m[0].length; } }
  return best && { name: cap(name), serving: best[1], per: { kcal: best[2], carbs: best[3], sugar: best[4], protein: best[5], fat: best[6] }, src: 'table' };
}
const cap = (s) => String(s || '').trim().replace(/^./, (c) => c.toUpperCase());

// "two slices of pizza and a coke, 3 cookies" → [{ qty, name }]
function splitText(text) {
  let t = String(text || '').toLowerCase().replace(/^(hey |ok )?dash[, ]+/, '').replace(/^(log|add)( that)?( food)?:?\s*/, '')
    .replace(/^(i (just |also )?(had|ate|drank|eaten|have eaten|am eating|'?m eating|'?m drinking)|i'm having|just had|ate|had)\s+/, '').replace(/\b(for (breakfast|lunch|dinner|a snack)|today|this (morning|afternoon|evening)|just now)\b/g, '');
  return t.split(/\s*(?:,|\band\b|\bplus\b|\bwith\b|&|\+)\s*/).map((p) => p.trim()).filter((p) => p.length > 1).map((p) => {
    let q = 1, m = p.match(/^(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|half(?: a)?|a couple(?: of)?|couple(?: of)?|a few|few|some|several)\s+/);
    if (m) { const w = m[1].replace(/ (a|of)$/, '').replace(/^a /, ''); q = isFinite(+w) ? +w : NUMW[w] || 1; p = p.slice(m[0].length); }
    p = p.replace(/^(slices?|pieces?|cups?|glass(es)?|bowls?|cans?|bottles?|plates?|servings?|bites?|handfuls?|scoops?|bars?|packs?|bags?)\s+(of\s+)?/, '').replace(/^of\s+/, '');
    return { qty: q, name: p };
  });
}

class Food {
  constructor(o) { Object.assign(this, o); }   // { llm: { url(), model() }, cache: () => obj, saveCache(obj) }
  async off(path) {
    const r = await fetch(OFF + path, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) throw new Error('Open Food Facts said ' + r.status); return r.json();
  }
  product(p) {
    if (!p) return null; const n = p.nutriments || {};
    const hasServ = n['energy-kcal_serving'] != null || n.carbohydrates_serving != null, k = hasServ ? '_serving' : '_100g';
    const per = { kcal: r1(n['energy-kcal' + k] != null ? n['energy-kcal' + k] : n['energy' + k] != null ? n['energy' + k] / 4.184 : null), carbs: r1(n['carbohydrates' + k]), sugar: r1(n['sugars' + k]), protein: r1(n['proteins' + k]), fat: r1(n['fat' + k]) };
    if (per.kcal == null && per.carbs == null) return null;
    return { name: cap(p.product_name || p.generic_name || 'Product'), brand: String(p.brands || '').split(',')[0].trim(), serving: hasServ ? (p.serving_size || '1 serving') : '100 g', per, src: 'off', code: p.code || '' };
  }
  async barcode(code) {
    code = String(code || '').replace(/\D/g, ''); if (code.length < 6) throw new Error('That barcode is too short');
    const c = this.cache ? this.cache() : {}; if (c['bc:' + code]) return c['bc:' + code];
    const j = await this.off('/api/v2/product/' + code + '.json?fields=product_name,generic_name,brands,nutriments,serving_size,code');
    const it = j && j.status === 1 ? this.product(j.product) : null;
    if (!it) throw new Error('That product isn’t in the Open Food Facts database — type what it is instead');
    if (this.saveCache) this.saveCache('bc:' + code, it); return it;
  }
  async search(q) {
    const c = this.cache ? this.cache() : {}, k = 'q:' + q.toLowerCase(); if (c[k]) return c[k];
    const j = await this.off('/cgi/search.pl?search_simple=1&json=1&page_size=6&fields=product_name,generic_name,brands,nutriments,serving_size,code&search_terms=' + encodeURIComponent(q));
    const list = (j.products || []).map((p) => this.product(p)).filter(Boolean).slice(0, 5);
    if (list.length && this.saveCache) this.saveCache(k, list); return list;
  }
  async aiParse(text) {
    const model = this.llm && await this.llm.model(); if (!model) return null;
    const prompt = 'Split what this person ate or drank into food items and estimate the nutrition of each item as eaten (the whole quantity). Reply with JSON only: ' +
      '{"items":[{"name":"Pizza","brand":"","qty":2,"serving":"slice","kcal":570,"carbs":72,"sugar":8,"protein":24,"fat":20}]}. Use typical US portions. Text: ' + JSON.stringify(String(text).slice(0, 300));
    try {
      const r = await fetch(this.llm.url() + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt, stream: false, format: 'json', keep_alive: '30m', options: { temperature: 0.1, num_predict: 600 } }), signal: AbortSignal.timeout(60e3) });
      const j = JSON.parse((await r.json()).response || '{}');
      return (Array.isArray(j.items) ? j.items : []).slice(0, 10).map((x) => ({ qty: Number(x.qty) > 0 ? Number(x.qty) : 1, name: cap(x.name), brand: String(x.brand || '').slice(0, 40), serving: String(x.serving || '').slice(0, 40),
        total: { kcal: r1(+x.kcal), carbs: r1(+x.carbs), sugar: r1(+x.sugar), protein: r1(+x.protein), fat: r1(+x.fat) } })).filter((x) => x.name);
    } catch (e) { return null; }
  }
  // one item (qty + name, maybe brand) → nutrition
  async item(qty, name, brand) {
    const full = ((brand ? brand + ' ' : '') + name).trim();
    let hit = !brand && fromTable(name);
    if (!hit) { try { const l = await this.search(full); if (l.length) hit = l[0]; } catch (e) { /* no internet or OFF down */ } }
    if (!hit && brand) hit = fromTable(name);
    if (!hit) return null;
    const tot = {}; Object.keys(hit.per).forEach((k) => { tot[k] = hit.per[k] == null ? null : r1(hit.per[k] * qty); });
    return { qty, name: hit.src === 'off' ? hit.name : cap(name), brand: brand || hit.brand || '', serving: hit.serving, total: tot, src: hit.src, code: hit.code || '' };
  }
  // free text → items with nutrition
  async parse(text) {
    const parts = splitText(text), out = [];
    let ai = null; const brandy = /\b(tropicana|coca|pepsi|minute maid|simply|chobani|kellogg|cheerios|oreo|lay'?s|doritos|starbucks|mcdonald|wendy|chick|subway|kraft|nabisco|hershey|reese)/i.test(text);
    for (const p of parts) {
      const r = !brandy && fromTable(p.name) ? await this.item(p.qty, p.name) : null;
      if (r) { out.push(r); continue; }
      if (ai == null) ai = (await this.aiParse(text)) || [];
      const a = ai.find((x) => x.name.toLowerCase().indexOf(p.name.split(' ').pop()) >= 0) || (parts.length === 1 && ai.length === 1 ? ai[0] : null);
      if (a && a.total.kcal != null) { out.push(Object.assign({ src: 'ai' }, a)); continue; }
      const s = await this.item(p.qty, p.name);
      out.push(s || { qty: p.qty, name: cap(p.name), brand: '', serving: '', total: { kcal: null, carbs: null, sugar: null, protein: null, fat: null }, src: 'unknown' });
    }
    return out;
  }
}
module.exports = { Food, splitText, fromTable };
