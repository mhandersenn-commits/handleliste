import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Søker etter varer hos Kassalapp for innloggede medlemmer av en husstand.
// Oda er hoveddatabasen: varer som finnes hos Oda vises først, med Odas produktnummer.
// Kassalapp-nøkkelen ligger som hemmelighet på serveren og sendes aldri til appen.

const ALLOWED = ["https://mhandersenn-commits.github.io", "http://localhost:8000"];
function cors(req: Request) {
  const o = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED.includes(o) ? o : ALLOWED[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  };
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: m } = await sb.from("household_members").select("household_id").limit(1);
    if (!m || !m.length) return json(req, { feil: "Ingen tilgang" }, 403);

    const url = new URL(req.url);
    let q = url.searchParams.get("q") ?? "";
    if (req.method === "POST") { try { q = (await req.json()).q ?? q; } catch { /* ignore */ } }
    q = String(q).trim().slice(0, 60);
    if (q.length < 2) return json(req, { varer: [] });

    const key = Deno.env.get("KASSALAPP_KEY");
    if (!key) return json(req, { feil: "Kassalapp-nøkkel mangler på serveren" }, 500);

    const r = await fetch("https://kassal.app/api/v1/products?" + new URLSearchParams({ search: q, size: "100" }), {
      headers: { Authorization: "Bearer " + key, Accept: "application/json" },
    });
    if (!r.ok) return json(req, { feil: "Kassalapp svarte " + r.status }, 502);
    const data = (await r.json()).data ?? [];

    const groups = new Map<string, any>();
    for (const p of data) {
      if (typeof p.current_price !== "number" || !p.store?.name) continue;
      const k = p.ean || (p.name + "|" + p.store.name);
      const g = groups.get(k) ?? {
        ean: p.ean ?? null, navn: p.name, merke: p.brand ?? null,
        vekt: p.weight ? `${p.weight} ${p.weight_unit ?? ""}`.trim() : null,
        bilde: p.image ?? null, priser: {} as Record<string, number>, oda_id: null as number | null,
      };
      const s = p.store.name;
      if (g.priser[s] === undefined || p.current_price < g.priser[s]) g.priser[s] = p.current_price;
      if (/oda/i.test(s)) {
        const mm = String(p.url ?? "").match(/\/products\/(\d+)/);
        if (mm) g.oda_id = Number(mm[1]);
        g.navn = p.name; // Odas navn på varen
      }
      groups.set(k, g);
    }
    const varer = [...groups.values()].map((g) => {
      const vals = Object.values(g.priser) as number[];
      const oda = Object.keys(g.priser).some((s) => /oda/i.test(s));
      return { ...g, oda, billigst: Math.min(...vals), butikker: vals.length };
    }).sort((a, b) => (Number(b.oda) - Number(a.oda)) || b.butikker - a.butikker || a.billigst - b.billigst).slice(0, 25);

    return json(req, { varer });
  } catch (e) {
    return json(req, { feil: String(e) }, 500);
  }
});
