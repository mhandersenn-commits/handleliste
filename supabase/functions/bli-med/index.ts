import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// «Bli med» uten e-post: lager en konto med brukernavn og passord, og legger en forespørsel
// som eieren av lista må godkjenne. Uten riktig kode fra eieren skjer ingenting.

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
export const USER_DOMAIN = "bruker.example.com";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return json(req, { feil: "Bare POST" }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    const username = String(b.brukernavn ?? "").trim().toLowerCase();
    const password = String(b.passord ?? "");
    const code = String(b.kode ?? "").trim().toUpperCase();
    if (!/^[a-z0-9æøå._-]{3,24}$/.test(username)) return json(req, { feil: "Brukernavnet må ha 3–24 tegn: bokstaver, tall, punktum, bindestrek." }, 400);
    if (password.length < 8 || password.length > 72) return json(req, { feil: "Passordet må ha minst 8 tegn." }, 400);
    if (!/^[A-Z0-9]{6}$/.test(code)) return json(req, { feil: "Koden har 6 tegn. Spør den som delte lista." }, 400);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: hh } = await admin.from("households").select("id").eq("join_code", code).maybeSingle();
    if (!hh) return json(req, { feil: "Fant ingen liste med den koden. Sjekk at den er skrevet riktig." }, 404);
    const { count } = await admin.from("join_requests").select("id", { count: "exact", head: true }).eq("household_id", hh.id).eq("status", "venter");
    if ((count ?? 0) >= 10) return json(req, { feil: "Det er for mange som venter på godkjenning. Be eieren se på dem først." }, 429);

    // Brukernavnet blir til en intern e-postadresse som aldri får e-post (kontoen bekreftes her)
    const email = `${username}@${USER_DOMAIN}`;
    const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { brukernavn: username } });
    if (error) {
      const taken = /already|registered|exists/i.test(error.message);
      return json(req, { feil: taken ? "Brukernavnet er tatt. Velg et annet." : "Klarte ikke å lage kontoen: " + error.message }, taken ? 409 : 500);
    }
    const { error: e2 } = await admin.from("join_requests").insert({ household_id: hh.id, username, email });
    if (e2) return json(req, { feil: "Kontoen er laget, men forespørselen feilet: " + e2.message }, 500);
    return json(req, { ok: true });
  } catch (e) {
    return json(req, { feil: String(e) }, 500);
  }
});
