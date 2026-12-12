import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { compare } from "./compare.js";

// Kjører prissammenligningen på serveren på sekunder, i stedet for å vente på Claude.
// Kalles av appen med { request_id } etter at forespørselen er lagt i oda_requests.

const ALLOWED = ["https://mhandersenn-commits.github.io", "http://localhost:8000"];
const cors = (req: Request) => {
  const o = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED.includes(o) ? o : ALLOWED[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
};
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

const KEY = Deno.env.get("KASSALAPP_KEY") ?? "";
const cache = new Map<string, any[]>();
async function kassal(path: string): Promise<any[]> {
  if (cache.has(path)) return cache.get(path)!;
  const r = await fetch("https://kassal.app/api/v1/" + path, { headers: { Authorization: "Bearer " + KEY, Accept: "application/json" } });
  if (r.status === 404) { cache.set(path, []); return []; }
  if (!r.ok) throw new Error("Kassalapp svarte " + r.status);
  const d = (await r.json()).data;
  const list = Array.isArray(d) ? d : (d?.products ?? []);
  cache.set(path, list);
  return list;
}
const lookup = {
  ean: (ean: string) => kassal("products/ean/" + encodeURIComponent(ean)),
  search: (q: string) => kassal("products?" + new URLSearchParams({ search: String(q).slice(0, 60), size: "40" })),
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let requestId = "";
  try {
    // Hvem spør, og hvilken husstand? (sjekkes med brukerens egen innlogging)
    const user = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: m } = await user.from("household_members").select("household_id").limit(1);
    if (!m?.length) return json(req, { feil: "Ingen tilgang" }, 403);
    const hid = m[0].household_id;
    if (!KEY) return json(req, { feil: "Kassalapp-nøkkel mangler på serveren" }, 500);

    requestId = String((await req.json().catch(() => ({}))).request_id ?? "");
    const { data: rq } = await admin.from("oda_requests").select("id, household_id, kind, status").eq("id", requestId).maybeSingle();
    if (!rq || rq.household_id !== hid || rq.kind !== "sammenlign") return json(req, { feil: "Fant ikke forespørselen" }, 404);
    if (rq.status !== "ny") return json(req, { feil: "Forespørselen er allerede " + rq.status }, 409);
    await admin.from("oda_requests").update({ status: "behandles" }).eq("id", requestId).eq("status", "ny");

    const [{ data: items }, { data: register }, { data: settings }, { data: cat }] = await Promise.all([
      admin.from("items").select("id,name,qty,ean,product_name,store_only,variant,oda_product_id").eq("household_id", hid)
        .eq("is_suggestion", false).eq("checked", false).eq("in_oda_cart", false),
      admin.from("product_register").select("keywords,label,variants").eq("household_id", hid),
      admin.from("household_settings").select("*").eq("household_id", hid).maybeSingle(),
      admin.from("oda_catalog").select("oda_product_id,price").eq("household_id", hid),
    ]);
    const odaPrices = Object.fromEntries((cat ?? []).filter((c) => c.price != null).map((c) => [c.oda_product_id, c.price]));

    const { result, assign } = await compare({ items: items ?? [], register: register ?? [], settings: settings ?? {}, lookup, odaPrices });

    // Avbrutt mens vi jobbet? Da skrives ingenting.
    const { data: now } = await admin.from("oda_requests").select("status").eq("id", requestId).maybeSingle();
    if (now?.status !== "behandles") return json(req, { feil: "Avbrutt" }, 409);

    for (const a of assign) {
      const patch: Record<string, unknown> = { store: a.store };
      if (a.oda_id) patch.oda_product_id = a.oda_id;
      await admin.from("items").update(patch).eq("id", a.id).eq("household_id", hid).eq("store_only", false);
    }
    await admin.from("oda_requests").update({ status: "ferdig", finished_at: new Date().toISOString(), result }).eq("id", requestId);
    return json(req, { ok: true, result });
  } catch (e) {
    if (requestId) {
      await admin.from("oda_requests").update({ status: "feil", finished_at: new Date().toISOString(), result: { oppsummering: "Prissammenligningen feilet: " + String(e).slice(0, 200) } }).eq("id", requestId);
    }
    return json(req, { feil: String(e) }, 500);
  }
});
