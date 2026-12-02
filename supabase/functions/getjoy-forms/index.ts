// GetJoy beta: receives the two footer forms ("Submit an event" and "How can we make this site more useful to you?",
// also used by the floating Feedback button), saves each one in the docs table and emails it to the site owner via Resend.
// Deployed as a Supabase Edge Function named getjoy-forms, with verify_jwt off (the page has no logged-in user).
// Secrets: RESEND_API_KEY, NOTIFY_EMAIL (the address that receives the forms; set by the owner in the Supabase dashboard).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
const FROM = "GetJoy <RecommendedEvents@getjoy.com>";
const ORIGINS = [/^https:\/\/(beta\.)?getjoy\.com$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const cors = (origin: string | null) => ({
  "Access-Control-Allow-Origin": origin && ORIGINS.some(r => r.test(origin)) ? origin : "https://beta.getjoy.com",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Vary": "Origin",
});
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clip = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);
const okEmail = (s: string) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(s);
const okUrl = (s: string) => /^https?:\/\/[^\s]{3,500}$/i.test(s);
const reply = (body: unknown, status: number, h: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: h });

Deno.serve(async (req) => {
  const h = { ...cors(req.headers.get("origin")), "Content-Type": "application/json" };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405, h);
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return reply({ error: "bad json" }, 400, h); }
  if (clip(b.website, 200)) return reply({ ok: true }, 200, h); // hidden field that only bots fill in

  const kind = b.kind === "event" ? "event" : b.kind === "idea" ? "idea" : "";
  const email = clip(b.email, 254), where = clip(b.where, 200), city = clip(b.city, 60), t = new Date().toISOString();
  if (!kind) return reply({ error: "bad kind" }, 400, h);
  if (email && !okEmail(email)) return reply({ error: "bad email" }, 400, h);

  let data: Record<string, unknown>, subject: string, rows: [string, string][];
  if (kind === "idea") {
    const text = clip(b.text, 4000);
    if (text.length < 2) return reply({ error: "empty" }, 400, h);
    data = { t, text, email: email || null, where, city, ua: clip(req.headers.get("user-agent"), 200) };
    subject = "GetJoy idea: " + text.replace(/\s+/g, " ").slice(0, 60);
    rows = [["Message", text], ["From", email || "(no email given)"], ["Page", where || "home"], ["City setting", city]];
  } else {
    const ev = {
      title: clip(b.title, 160), date: clip(b.date, 10), time: clip(b.time, 5), endDate: clip(b.endDate, 10),
      venue: clip(b.venue, 120), address: clip(b.address, 200), city: clip(b.eventCity, 60), url: clip(b.url, 500),
      price: clip(b.price, 60), description: clip(b.description, 1500),
    };
    if (!ev.title || !/^\d{4}-\d{2}-\d{2}$/.test(ev.date) || !ev.venue || !ev.city || !okUrl(ev.url) || !okEmail(email))
      return reply({ error: "missing fields" }, 400, h);
    data = { t, ...ev, email, status: "new" };
    subject = "GetJoy event submitted: " + ev.title.slice(0, 70);
    rows = [["Event", ev.title], ["When", ev.date + (ev.time ? " " + ev.time : "") + (ev.endDate ? " to " + ev.endDate : "")],
      ["Where", ev.venue + (ev.address ? ", " + ev.address : "") + ", " + ev.city], ["Link", ev.url], ["Price", ev.price || "(not given)"],
      ["Description", ev.description || "(none)"], ["Submitted by", email],
      ["What happens next", "The next morning's GetJoy task checks it against the link and adds it if it's a real public event in the area."]];
  }

  const id = (kind === "event" ? "sub-" : "idea-") + crypto.randomUUID().replace(/-/g, "");
  const SB = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const saved = await fetch(SB + "/rest/v1/docs", {
    method: "POST",
    headers: { apikey: SK, Authorization: "Bearer " + SK, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ coll: kind === "event" ? "submissions" : "feedback", id, data }),
  });

  let mailed = false;
  const to = Deno.env.get("NOTIFY_EMAIL");
  if (to) {
    const html = `<div style="font-family:system-ui,sans-serif;max-width:600px;color:#1A1410"><h2 style="margin:0 0 12px;font-size:18px">${esc(subject)}</h2><table style="border-collapse:collapse;font-size:14px">${
      rows.map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#6B5D52;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0;white-space:pre-wrap">${esc(v)}</td></tr>`).join("")
    }</table><p style="font-size:12px;color:#8A6D58;margin-top:16px">Sent from beta.getjoy.com${email ? ". Reply to this email to answer them." : "."}</p></div>`;
    const mail = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + Deno.env.get("RESEND_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], subject, html, ...(email ? { reply_to: email } : {}) }),
    });
    mailed = mail.ok;
  }
  if (!saved.ok && !mailed) return reply({ error: "not sent" }, 502, h);
  return reply({ ok: true, saved: saved.ok, mailed }, 200, h);
});
