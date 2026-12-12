// Prissammenligning for handlelista. Ren logikk: får inn varer, innstillinger og en funksjon for å slå opp i Kassalapp.

export const CHAIN_NAMES = { oda: 'Oda', kiwi: 'KIWI', meny: 'MENY', rema: 'REMA 1000', coop: 'Coop', spar: 'SPAR', joker: 'Joker', bunnpris: 'Bunnpris' };
const NG = new Set(['kiwi', 'meny', 'spar', 'joker']); // NorgesGruppen: Trumf
const FRUKT = /(epl|banan|gulrot|gulrøtt|paprika|agurk|potet|tomat|løk|brokkoli|pære|pærer|druer|bær|salat|frukt|grønt|søtpotet|sitron|lime|avokado|kål|selleri|ingefær)/i;
const BLEIER = /(bleie|libero|pampers|tørrklut|bind|tampong)/i;

export function chainOf(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('oda')) return 'oda';
  if (/(coop|extra|prix|mega|obs)/.test(n)) return 'coop';
  for (const k of ['kiwi', 'meny', 'rema', 'spar', 'joker', 'bunnpris']) if (n.includes(k)) return k;
  return null;
}
const priceOf = cp => (typeof cp === 'number' ? cp : (cp && typeof cp.price === 'number' ? cp.price : null));
const tokens = s => String(s || '').toLowerCase().replace(/[^a-zæøå0-9 ]/g, ' ').split(/\s+/).filter(t => t.length > 1);

// Lavest pris per kjede for en liste produkter fra Kassalapp
export function pricesByChain(products) {
  const out = {};
  for (const p of products || []) {
    const c = chainOf(p.store?.name); const pr = priceOf(p.current_price);
    if (!c || pr == null || pr <= 0) continue;
    if (out[c] == null || pr < out[c]) out[c] = pr;
  }
  return out;
}

// Odas eget produktnummer, hentet fra lenken til varen hos Oda (brukes når kurven fylles)
export function odaIdOf(products) {
  for (const p of products || []) {
    if (chainOf(p.store?.name) !== 'oda') continue;
    const m = String(p.url || '').match(/\/products\/(\d+)/); if (m) return Number(m[1]);
  }
  return null;
}

// Velg beste treff i et søk: flest felles ord, helst med Oda-pris, og øko hvis navnet sier øko
export function bestMatch(query, products) {
  const q = tokens(query), wantEco = /øko/i.test(query);
  const groups = new Map();
  for (const p of products || []) {
    if (priceOf(p.current_price) == null || !p.store?.name) continue;
    const k = p.ean || p.name; const g = groups.get(k) || { ean: p.ean || null, name: p.name, products: [] };
    g.products.push(p); groups.set(k, g);
  }
  let best = null, bestScore = -1;
  for (const g of groups.values()) {
    const t = new Set(tokens(g.name)); let s = q.filter(x => [...t].some(y => y.startsWith(x) || x.startsWith(y))).length * 3;
    const chains = pricesByChain(g.products);
    if (chains.oda != null) s += 6; // Oda er hoveddatabasen: varer som finnes der vinner
    s += Object.keys(chains).length * 0.5;
    if (wantEco && /øko/i.test(g.name)) s += 4; if (!wantEco && /øko/i.test(g.name)) s -= 1;
    if (s > bestScore) { bestScore = s; best = g; }
  }
  return best;
}

function feeFor(sub, tiers) {
  let fee = 0; for (const t of [...(tiers || [])].sort((a, b) => a.fra - b.fra)) if (sub >= t.fra) fee = t.gebyr; return fee;
}

// items: [{id,name,qty,ean,product_name,store_only,variant}], register: [{keywords,label,variants}], settings, lookup: {ean(ean)->products, search(q)->products}
export async function compare({ items, register, settings, lookup, odaPrices = {} }) {
  const norm = s => String(s || '').toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ').trim();
  const regFor = name => (register || []).find(r => (r.keywords || []).some(k => norm(k) === norm(name)));
  const chosen = (settings.stores || []).map(chainOf).filter(Boolean);
  const order = [...new Set(chosen)];
  const mem = settings.memberships || {};
  const pct = (settings.min_gain_pct ?? 15) / 100, minKr = settings.min_gain_kr ?? 75;

  const rows = [];
  // Slå opp fire og fire varer samtidig (Kassalapp tåler 60 kall i minuttet)
  const todo = items.filter(it => !it.store_only);
  for (let i = 0; i < todo.length; i += 4) await Promise.all(todo.slice(i, i + 4).map(async it => {
    const reg = regFor(it.name);
    const variant = reg?.variants?.find(v => v.key === it.variant) || reg?.variants?.[0];
    const label = reg ? reg.label + (variant ? ' – ' + String(variant.label).replace(/^[^·]*·\s*/, '') : '') : (it.product_name || it.name);
    let products = [], sure = false;
    try {
      if (it.ean) { products = await lookup.ean(it.ean); sure = true; }
      if (!products.length) {
        const q = variant?.oda_name || it.product_name || it.name;
        const found = await lookup.search(q);
        // Vet vi Odas produktnummer, ta nøyaktig den varen hvis Kassalapp har den
        let m = null;
        if (it.oda_product_id) {
          const hit = (found || []).find(p => chainOf(p.store?.name) === 'oda' && String(p.url || '').match(/\/products\/(\d+)/)?.[1] == it.oda_product_id);
          if (hit) m = { ean: hit.ean || null, name: hit.name, products: (found || []).filter(p => hit.ean ? p.ean === hit.ean : p === hit) };
        }
        if (!m) m = bestMatch(q, found);
        if (m?.ean) { const full = await lookup.ean(m.ean); products = full.length ? full : m.products; }
        else if (m) products = m.products;
        sure = sure || !!it.product_name || !!variant;
      }
    } catch { products = []; }
    const base = pricesByChain(products);
    // Oda-prisen fra husstandens Oda-katalog når Kassalapp ikke har varen hos Oda
    const known = it.oda_product_id ? odaPrices[it.oda_product_id] : null;
    if (known != null && (base.oda == null || !odaIdOf(products))) base.oda = Number(known);
    const eff = {};
    for (const [c, pr] of Object.entries(base)) {
      let p = pr;
      if (NG.has(c) && mem.trumf) p *= 0.99;
      if (c === 'kiwi' && mem.kiwi_pluss && BLEIER.test(label)) p *= 0.5;
      else if (c === 'kiwi' && mem.kiwi_pluss && FRUKT.test(label)) p *= 0.85;
      if (c === 'rema' && mem.rema_ae && FRUKT.test(label)) p *= 0.9;
      eff[c] = p;
    }
    rows.push({ it, label, sure, base, eff, qty: it.qty || 1, odaId: it.oda_product_id || odaIdOf(products) });
  }));
  rows.sort((a, b) => todo.indexOf(a.it) - todo.indexOf(b.it));

  // Beste butikk per vare (blant de valgte, Oda utenom)
  for (const r of rows) {
    const oda = r.eff.oda;
    const cands = order.filter(c => c !== 'oda' && r.eff[c] != null).map(c => ({ c, p: r.eff[c] }));
    if (!cands.length) { r.pick = oda != null ? 'oda' : null; continue; }
    const min = Math.min(...cands.map(x => x.p));
    const near = cands.filter(x => x.p <= min * 1.03); // nesten like billig: ta den mest lettvinte
    const best = near.sort((a, b) => order.indexOf(a.c) - order.indexOf(b.c))[0];
    r.best = best;
    if (oda == null) r.pick = best.c;
    else r.pick = (oda - best.p) / oda >= pct ? best.c : 'oda';
  }

  // Grupper per butikk og sjekk om turen lønner seg, med Odas småordregebyr
  const tiers = settings.oda_fee_tiers;
  const odaSub = () => rows.filter(r => r.pick === 'oda' && r.base.oda != null).reduce((s, r) => s + r.base.oda * r.qty, 0);
  const trips = {};
  for (const r of rows) if (r.pick && r.pick !== 'oda' && r.eff.oda != null) (trips[r.pick] = trips[r.pick] || []).push(r);
  const tripSaving = c => trips[c].reduce((s, r) => s + (r.eff.oda - r.eff[c]) * r.qty, 0);
  const notes = [];
  for (const c of Object.keys(trips).sort((a, b) => tripSaving(b) - tripSaving(a))) {
    const moved = trips[c].reduce((s, r) => s + r.base.oda * r.qty, 0);
    const before = odaSub() + moved; // Oda-summen hvis disse varene også ble bestilt der
    const feeDelta = feeFor(before - moved, tiers) - feeFor(before, tiers);
    const net = tripSaving(c) - feeDelta;
    if (net < minKr) {
      trips[c].forEach(r => { r.pick = 'oda'; });
      notes.push(CHAIN_NAMES[c] + ' ville spart ' + net.toFixed(0) + ' kr' + (feeDelta > 0 ? ' (etter ' + feeDelta + ' kr høyere Oda-gebyr)' : '') + ', under grensen på ' + minKr + ' kr');
      delete trips[c];
    } else { trips[c].net = net; trips[c].feeDelta = feeDelta; }
  }
  // Når en tur blir av: ta med alt annet som er billigere der også
  for (const c of Object.keys(trips)) {
    for (const r of rows) if (r.pick === 'oda' && r.eff[c] != null && r.eff.oda != null && r.eff[c] < r.eff.oda * 0.98) { r.pick = c; trips[c].push(r); trips[c].net += (r.eff.oda - r.eff[c]) * r.qty; }
  }
  // Varer uten Oda-pris går til beste butikk uansett
  const fmt = n => Math.round(n * 100) / 100;
  const groups = {};
  for (const r of rows) {
    const g = r.pick || 'ukjent';
    (groups[g] = groups[g] || []).push(r);
  }
  const grupper = [];
  const sumOf = (arr, c) => arr.reduce((s, r) => s + ((c === 'ukjent' ? 0 : r.base[c]) || 0) * r.qty, 0);
  for (const c of ['oda', ...order.filter(x => x !== 'oda'), 'ukjent']) {
    const arr = groups[c]; if (!arr) continue;
    const sum = sumOf(arr, c);
    const g = { sted: c === 'ukjent' ? 'Uten pris i Kassalapp – bestilles hos Oda' : CHAIN_NAMES[c] || c, sum: c === 'ukjent' ? undefined : fmt(sum), varer: [] };
    if (c === 'oda') { const fee = feeFor(sum, tiers); g.merknad = 'Odas småordregebyr: ' + fee + ' kr'; const next = [...(tiers || [])].sort((a, b) => a.fra - b.fra).find(t => t.fra > sum); if (next) g.merknad += ' – ' + Math.ceil(next.fra - sum) + ' kr til gir ' + next.gebyr + ' kr'; }
    else if (c !== 'ukjent' && trips[c]) g.merknad = 'Sparer ca. ' + Math.round(trips[c].net) + ' kr mot Oda' + (trips[c].feeDelta > 0 ? ' (gebyret hos Oda øker ' + trips[c].feeDelta + ' kr)' : '');
    for (const r of arr) {
      const pris = c === 'ukjent' ? undefined : fmt((r.base[c] || 0) * r.qty);
      const spart = c !== 'oda' && c !== 'ukjent' && r.eff.oda != null ? fmt((r.eff.oda - r.eff[c]) * r.qty) : undefined;
      g.varer.push({ navn: r.label + (r.sure ? '' : ' (antatt vare)'), antall: r.qty, pris, spart, item_id: r.it.id });
    }
    grupper.push(g);
  }
  const tripsKept = Object.keys(trips);
  const totalSave = tripsKept.reduce((s, c) => s + trips[c].net, 0);
  const tittel = tripsKept.length ? 'Forslag: Oda + ' + tripsKept.map(c => CHAIN_NAMES[c]).join(' + ') : 'Forslag: alt hos Oda';
  const oppsummering = (tripsKept.length ? 'Sparer ca. ' + Math.round(totalSave) + ' kr. ' : '') + (notes.length ? notes.join('. ') + '. ' : '') + (rows.some(r => !r.sure) ? 'Varer merket «antatt vare» er gjettet ut fra navnet – trykk tannhjulet for å velge riktig.' : '');
  const assign = rows.map(r => ({ id: r.it.id, store: r.pick && r.pick !== 'oda' && r.pick !== 'ukjent' ? CHAIN_NAMES[r.pick] : 'Oda', oda_id: r.odaId }));
  return { result: { tittel, oppsummering: oppsummering.trim(), grupper }, assign };
}
