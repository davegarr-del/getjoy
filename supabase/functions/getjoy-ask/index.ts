// GetJoy beta: "Ask GetJoy" AI search. When the site's own search finds little, the page sends the person's words here.
// This function gives Claude Haiku the whole upcoming catalog (one compact line per event, cached by Anthropic so repeat
// searches are cheap) and asks it which events fit, with a short reason for each. The page then applies the person's
// city, distance and dates to the ids it gets back.
// Deployed as a Supabase Edge Function named getjoy-ask, with verify_jwt off (the page has no logged-in user).
// Secrets: ANTHROPIC_API_KEY (set by the owner in the Supabase dashboard), RESEND_API_KEY and NOTIFY_EMAIL (shared with
// getjoy-forms). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// Spending: every call's cost is added to docs row coll "ai", id "usage". Each time the running total passes another $25,
// the owner gets one email. As a guard against abuse, it stops answering for the day after $3 in one day, and allows
// 30 searches an hour from one address.
const MODEL = "claude-haiku-5-5";
const PRICE = { in: 0.10, cacheWrite: 0.125, cacheRead: 0.01, out: 0.50 }; // USD per million tokens, prompts up to 100K tokens
const ALERT_EVERY = 25, DAILY_CAP = 3, PER_HOUR = 30;
const FROM = "GetJoy <RecommendedEvents@getjoy.com>";
const ORIGINS = [/^https:\/\/((beta|www)\.)?getjoy\.com$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const cors = (origin: string | null) => ({
  "Access-Control-Allow-Origin": origin && ORIGINS.some(r => r.test(origin)) ? origin : "https://beta.getjoy.com",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Vary": "Origin",
});
const reply = (body: unknown, status: number, h: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: h });
const SB = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sbh = { apikey: SK, Authorization: "Bearer " + SK, "Content-Type": "application/json" };

// The catalog, as compact lines, rebuilt at most every 20 minutes.
let cat: { at: number; text: string; n: number; ids: string[] } | null = null;
const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fmtDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric" });
async function catalog() {
  if (cat && Date.now() - cat.at < 20 * 60e3) return cat;
  const r = await fetch(SB + "/storage/v1/object/public/site/events.json");
  const j = await r.json();
  const now = Date.now(), lines: string[] = [], ids: string[] = [];
  // Under 100K tokens (above that, Haiku costs five times as much; event lines run about 2 characters a token):
  // the next 60 days (niche events only for the next 2 weeks), short numbers instead of the long ids, and either the
  // event's related interests or its tags.
  const md = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "numeric", day: "numeric" });
  const hm = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" });
  for (const e of j.events || []) {
    const st = Date.parse(e.start), end = e.end ? Date.parse(e.end) : st + 3 * 3600e3;
    if (end < now) continue;
    if (!e.movie && st > now + 60 * 864e5) continue;
    if ((e.appeal ?? 2) < 2 && st > now + 14 * 864e5) continue;
    const s = new Date(e.start);
    const when = e.movie ? "in theaters from " + md.format(s) : md.format(s).replace(",", "") + (e.timeKnown ? " " + hm.format(s).replace(" ", "").toLowerCase() : "") + (e.end && e.end.slice(0, 10) !== e.start.slice(0, 10) ? " to " + md.format(new Date(e.end)).replace(",", "") : "");
    const price = e.free || e.priceMin === 0 ? "free" : e.priceMin != null ? "$" + Math.round(e.priceMin) : "";
    const words = ((e.about && e.about.length ? e.about : e.tags) || []).slice(0, 6).join(", ");
    ids.push(e.id);
    lines.push([String(ids.length), String(e.title).slice(0, 60), when, e.movie ? "theaters everywhere" : String(e.venue || "").slice(0, 28) + ", " + e.city, price, e.kids ? "kids" : "", words].filter(Boolean).join("|"));
  }
  // Stay well under 100K tokens (about 4 characters each): if the catalog grows, drop the events furthest out.
  let text = lines.join("\n");
  while (text.length > 185000 && lines.length > 100) { lines.pop(); ids.pop(); text = lines.join("\n"); }
  cat = { at: Date.now(), text, n: lines.length, ids };
  return cat;
}

const hits = new Map<string, number[]>();
async function usage() {
  const r = await fetch(SB + "/rest/v1/docs?coll=eq.ai&id=eq.usage&select=data", { headers: sbh });
  const rows = await r.json().catch(() => []);
  return (rows[0]?.data || { total: 0, calls: 0, days: {}, months: {}, alerted: 0 }) as any;
}
async function saveUsage(u: any) {
  await fetch(SB + "/rest/v1/docs", { method: "POST", headers: { ...sbh, Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ coll: "ai", id: "usage", data: u }) });
}

Deno.serve(async (req) => {
  const h = { ...cors(req.headers.get("origin")), "Content-Type": "application/json" };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405, h);
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return reply({ error: "bad json" }, 400, h); }
  const q = String(b.q ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (q.length < 2) return reply({ error: "empty" }, 400, h);
  const near = String(b.near ?? "").slice(0, 60), dates = String(b.dates ?? "").slice(0, 60);

  // Guards: per-address rate and the day's spending.
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
  const recent = (hits.get(ip) || []).filter(t => Date.now() - t < 3600e3);
  if (recent.length >= PER_HOUR) return reply({ error: "slow down" }, 429, h);
  recent.push(Date.now()); hits.set(ip, recent);
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }), month = day.slice(0, 7);
  const u = await usage();
  if ((u.days?.[day]?.cost || 0) >= DAILY_CAP) return reply({ error: "resting" }, 503, h);

  const c = await catalog();
  const today = fmtDay.format(new Date());
  const system = [
    { type: "text", text: "You help people find things to do on GetJoy, a local events site for Palo Alto and nearby (plus major events in San Jose and San Francisco). Below is every upcoming event, one per line: number|title|when|venue, city|price|kids (if good for kids)|related interests or tags.\n\n" + c.text, cache_control: { type: "ephemeral" } },
    { type: "text", text: "Today is " + today + ". Read the person's request and choose the events from the list that best fit it: what they asked for, and things closely related that the same person would enjoy (e.g. for \"video games\": a Smash Bros tournament, a game music concert, an open gaming night, a vintage computer game demo). Respect any day, time, price, age or place in the request. Only use numbers from the list. Rank best first, at most 20. For each, give a short reason in plain words (under 12 words) that says why it fits this request, without repeating the title. Reply with one JSON object and nothing else, before or after it: {\"understood\": \"<the request in a few plain words, e.g. 'video games and gaming'>\", \"picks\": [{\"n\": <number>, \"why\": \"<reason>\"}]}. If nothing fits, return an empty picks list. Never suggest buying products; only events from the list." },
  ];
  const user = "Request: " + q + (near ? "\nThey are browsing near: " + near : "") + (dates ? "\nDates they have selected: " + dates : "");
  const ar = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": Deno.env.get("ANTHROPIC_API_KEY") || Deno.env.get("Anthropic_API_Key") || "", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1200, thinking: { type: "disabled" }, system, messages: [{ role: "user", content: user }] }),
  });
  const aj = await ar.json().catch(() => ({}));
  if (!ar.ok) { console.log("anthropic error", ar.status, JSON.stringify(aj).slice(0, 300)); return reply({ error: "ai unavailable", dbg: b.debug === "gj-" + day ? aj : undefined }, 502, h); }

  // Cost of this call, added to the running totals.
  const us = aj.usage || {};
  const promptTokens = (us.input_tokens || 0) + (us.cache_creation_input_tokens || 0) + (us.cache_read_input_tokens || 0);
  const tier = promptTokens > 100000 ? 5 : 1; // prompts over 100K tokens pay five times the rate
  const cost = tier * ((us.input_tokens || 0) * PRICE.in + (us.cache_creation_input_tokens || 0) * PRICE.cacheWrite + (us.cache_read_input_tokens || 0) * PRICE.cacheRead + (us.output_tokens || 0) * PRICE.out) / 1e6;
  u.total = (u.total || 0) + cost; u.calls = (u.calls || 0) + 1;
  u.days = u.days || {}; u.days[day] = { cost: (u.days[day]?.cost || 0) + cost, calls: (u.days[day]?.calls || 0) + 1 };
  for (const k of Object.keys(u.days)) if (k < new Date(Date.now() - 40 * 864e5).toISOString().slice(0, 10)) delete u.days[k];
  u.months = u.months || {}; u.months[month] = { cost: (u.months[month]?.cost || 0) + cost, calls: (u.months[month]?.calls || 0) + 1 };
  const step = Math.floor(u.total / ALERT_EVERY) * ALERT_EVERY;
  const alert = step >= ALERT_EVERY && step > (u.alerted || 0);
  if (alert) u.alerted = step;
  u.updatedAt = new Date().toISOString();
  await saveUsage(u);
  if (alert && Deno.env.get("NOTIFY_EMAIL") && Deno.env.get("RESEND_API_KEY")) {
    const html = `<div style="font-family:system-ui,sans-serif;max-width:560px;color:#1A1410"><h2 style="margin:0 0 10px">GetJoy AI search has now cost $${u.total.toFixed(2)}</h2><p>That's ${u.calls} AI searches since it started. This month: $${u.months[month].cost.toFixed(2)} over ${u.months[month].calls} searches.</p><p>You asked to hear each time it passes another $${ALERT_EVERY}. To stop it, remove the ANTHROPIC_API_KEY secret in Supabase (Edge Functions, Secrets) or ask Claude to turn it off.</p></div>`;
    await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + Deno.env.get("RESEND_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [Deno.env.get("NOTIFY_EMAIL")], subject: `GetJoy AI search passed $${step}`, html }) }).catch(() => {});
  }

  const text = (aj.content || []).map((x: any) => x.text || "").join("");
  let out: any = {};
  // Use the last complete answer, in case the model corrected itself partway through.
  for (const start of [text.lastIndexOf('{"understood"'), text.indexOf("{")]) {
    if (start < 0) continue;
    let depth = 0, end = -1;
    for (let i = start; i < text.length; i++) { if (text[i] === "{") depth++; else if (text[i] === "}" && --depth === 0) { end = i; break; } }
    try { out = JSON.parse(text.slice(start, end + 1)); break; } catch { out = {}; }
  }
  const picks = (Array.isArray(out.picks) ? out.picks : []).map((p: any) => ({ id: c.ids[(+p?.n || 0) - 1], why: String(p?.why || "").slice(0, 120) }))
    .filter((p: any) => p.id).slice(0, 20);
  const dbg = b.debug === "gj-" + day ? { usage: us, cost, lines: c.n, chars: c.text.length, raw: text.slice(0, 600), stop: aj.stop_reason } : undefined;
  return reply({ understood: String(out.understood || "").slice(0, 120), picks, dbg }, 200, h);
});
