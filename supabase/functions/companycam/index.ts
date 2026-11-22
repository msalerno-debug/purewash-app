// CompanyCam: copy photos your crew takes in CompanyCam onto the matching customer (and that day's job) in PureWash.
//  POST x-sync-token {}                 every 10 minutes: projects changed since the last run -> new photos
//  POST (owner/office) {action:"status"} | {action:"test"} | {action:"sync"}
//  POST (owner) {action:"start", days} | {action:"pause"} | {action:"resume"} | {action:"map", projectId, customerId|"ignore"|""}
// The access token is saved in Settings → APIs (COMPANYCAM_TOKEN). Projects are matched to customers by street
// address + ZIP, by map location, or by name; anything unclear waits in "Projects to match" for the owner.
// Photo records use the id "cc-<photo id>", so a photo is never imported twice.
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";

const SYNC_TOKEN = "62121c15aea9d2371823252cf4ef07afd3500c80";
const API = "https://api.companycam.com/v2";
const TZ = "America/New_York";
const PER_RUN = 30;          // photos copied per run (keeps each run well under the time limit)
const RUN_MS = 100_000;      // stop starting new work after this long
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
type Rec = Record<string, any>;
class CError extends Error { status: number; constructor(m: string, s = 0) { super(m); this.status = s; } }

/* ---------- small helpers ---------- */
const toMs = (v: unknown): number => { if (v === null || v === undefined || v === "") return 0; const n = Number(v); if (!isNaN(n)) return n > 1e12 ? n : n * 1000; const t = Date.parse(String(v)); return isNaN(t) ? 0 : t; };
const localDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const SUFFIX: Record<string, string> = { street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", lane: "ln", court: "ct", boulevard: "blvd", place: "pl", terrace: "ter", parkway: "pkwy", highway: "hwy", circle: "cir", north: "n", south: "s", east: "e", west: "w", route: "rt", rte: "rt", apartment: "apt", suite: "ste" };
const normStreet = (s: unknown) => String(s || "").toLowerCase().replace(/[.,#]/g, " ").split(/\s+/).filter(Boolean).map((w) => SUFFIX[w] || w).join(" ");
const zip5 = (z: unknown) => String(z || "").replace(/\D/g, "").slice(0, 5);
const normName = (s: unknown) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).sort().join(" ");
const distMi = (a: number, b: number, c: number, d: number) => { const r = (x: number) => x * Math.PI / 180; const h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 7917.6 * Math.asin(Math.min(1, Math.sqrt(h))); };
const custLabel = (c: Rec) => { const ln = String(c.lastName || "").trim(), fn = String(c.firstName || "").trim(); return ln || fn ? [ln, fn].filter(Boolean).join(", ") : String(c.name || c.company || "Customer"); };
const projAddr = (p: Rec) => { const a = (p.address || {}) as Rec; return [a.street_address_1, a.city, [a.state, a.postal_code].filter(Boolean).join(" ")].map((x) => String(x || "").trim()).filter(Boolean).join(", "); };

async function getState(admin: SupabaseClient, key: string) { const { data } = await admin.from("sync_state").select("value").eq("key", key).maybeSingle(); return (data?.value ?? null) as Rec | null; }
async function putState(admin: SupabaseClient, key: string, value: unknown) { await admin.from("sync_state").upsert({ key, value, updated_at: new Date().toISOString() }); }

async function token(admin: SupabaseClient) {
  const { data } = await admin.from("app_secrets").select("value").eq("key", "COMPANYCAM_TOKEN").maybeSingle();
  return String(data?.value ?? env("COMPANYCAM_TOKEN")).trim();
}
async function cc(tok: string, path: string, params: Record<string, string | number> = {}) {
  const u = new URL(API + path); for (const [k, v] of Object.entries(params)) if (v !== "" && v !== undefined) u.searchParams.set(k, String(v));
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(u, { headers: { Authorization: `Bearer ${tok}`, Accept: "application/json" } });
    if (r.status === 429) { await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); continue; }
    const text = await r.text(); let j: any = null; try { j = JSON.parse(text); } catch { /* not json */ }
    if (r.status === 401) throw new CError("CompanyCam didn't accept the access token. Create a new one in CompanyCam and save it in Settings → APIs.", 401);
    if (r.status === 403) throw new CError("This CompanyCam token isn't allowed to read projects and photos. Use a token from an admin account.", 403);
    if (!r.ok) throw new CError(`CompanyCam returned error ${r.status}${j?.errors ? ": " + JSON.stringify(j.errors).slice(0, 160) : ""}.`, r.status);
    return j;
  }
  throw new CError("CompanyCam is rate-limiting requests. The next run will continue.", 429);
}

/* ---------- matching projects to customers ---------- */
type Cust = { id: string; d: Rec };
function matchProject(p: Rec, custs: Cust[]): { id: string; how: string } | null {
  const a = (p.address || {}) as Rec;
  const st = normStreet(a.street_address_1), z = zip5(a.postal_code);
  if (st && z) { const hits = custs.filter((c) => normStreet(c.d.street) === st && zip5(c.d.zip) === z); if (hits.length === 1) return { id: hits[0].id, how: "address" }; }
  if (st && !z && a.city) { const hits = custs.filter((c) => normStreet(c.d.street) === st && String(c.d.city || "").trim().toLowerCase() === String(a.city).trim().toLowerCase()); if (hits.length === 1) return { id: hits[0].id, how: "address" }; }
  const lat = Number(p.coordinates?.lat), lon = Number(p.coordinates?.lon);
  if (lat && lon) {
    const near = custs.filter((c) => c.d.lat != null && c.d.lat !== "" && c.d.lng != null && distMi(lat, lon, Number(c.d.lat), Number(c.d.lng)) <= 0.04);
    if (near.length === 1) return { id: near[0].id, how: "location" };
  }
  const pn = normName(p.name);
  if (pn) { const hits = custs.filter((c) => pn === normName([c.d.firstName, c.d.lastName].join(" ")) || (c.d.company && pn === normName(c.d.company)) || pn === normName(c.d.name)); if (hits.length === 1) return { id: hits[0].id, how: "name" }; }
  return null;
}
async function loadCustomers(admin: SupabaseClient): Promise<Cust[]> {
  const out: Cust[] = []; let from = 0;
  for (;;) { const { data } = await admin.from("customers").select("id,data").range(from, from + 999); (data || []).forEach((r) => out.push({ id: r.id, d: r.data as Rec })); if (!data || data.length < 1000) break; from += 1000; }
  return out;
}

/* ---------- copying a photo ---------- */
function pickUri(ph: Rec): string {
  const uris = (Array.isArray(ph.uris) ? ph.uris : []) as Rec[];
  const by = (t: string) => uris.find((u) => u.type === t);
  const u = by("web") || by("original") || by("large") || uris[0];
  return String(u?.url || u?.uri || ph.photo_url || "");
}
function kindOf(ph: Rec): string {
  const txt = [ph.description, ...(Array.isArray(ph.tags) ? ph.tags.map((t: Rec) => t.display_value || t.value || t.name) : [])].join(" ").toLowerCase();
  if (/\bafter\b/.test(txt)) return "after";
  if (/\bbefore\b/.test(txt)) return "before";
  return "";
}
async function jobFor(admin: SupabaseClient, customerId: string, date: string, cache: Map<string, Rec[]>) {
  if (!cache.has(customerId)) { const { data } = await admin.from("jobs").select("id,data").eq("data->>customerId", customerId); cache.set(customerId, (data || []).map((r) => ({ id: r.id, ...(r.data as Rec) }))); }
  const js = cache.get(customerId)!.filter((j) => j.status !== "Cancelled" && j.date === date);
  return js.length ? String(js[0].id) : "";
}
async function copyPhoto(admin: SupabaseClient, ph: Rec, project: Rec, customerId: string, jobCache: Map<string, Rec[]>) {
  const url = pickUri(ph); if (!url) return false;
  const r = await fetch(url); if (!r.ok) throw new CError(`Couldn't download a photo from CompanyCam (${r.status}).`);
  const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
  if (!/^image\//.test(type)) return false;
  const bytes = new Uint8Array(await r.arrayBuffer());
  const assetId = crypto.randomUUID().replace(/-/g, "");
  const up = await admin.storage.from("photos").upload(assetId, bytes, { contentType: type, upsert: false });
  if (up.error) throw new CError("Couldn't save a photo: " + up.error.message);
  const at = toMs(ph.captured_at) || toMs(ph.created_at) || Date.now();
  const jobId = await jobFor(admin, customerId, localDate(at), jobCache);
  const desc = typeof ph.description === "string" ? ph.description.trim() : "";
  const doc = { jobId, customerId, kind: kindOf(ph), assetId, caption: desc.slice(0, 500), createdAt: at, by: "",
    source: "companycam", ccId: String(ph.id), ccProjectId: String(project.id), ccProject: String(project.name || ""), ccCreator: String(ph.creator_name || "") };
  const { error } = await admin.rpc("bulk_upsert_docs", { p_table: "photos", p_rows: [{ id: "cc-" + ph.id, data: doc }] });
  if (error) { await admin.storage.from("photos").remove([assetId]); throw new CError("Couldn't save a photo record: " + error.message); }
  return true;
}

/* ---------- one sync run ---------- */
async function run(admin: SupabaseClient, tok: string) {
  const t0 = Date.now();
  const st = (await getState(admin, "companycam:sync")) || {};
  if (!st.enabled) return { skipped: "not started" };
  if (st.paused) return { skipped: "paused" };
  const map = ((await getState(admin, "companycam:map")) || {}) as Record<string, Rec>;
  const custs = await loadCustomers(admin);
  const since = Number(st.cursor) || Math.floor(Date.now() / 1000) - 30 * 86400;
  const runStart = Math.floor(Date.now() / 1000);
  const jobCache = new Map<string, Rec[]>();
  let copied = 0, budgetHit = false, newUnmatched = 0;

  // projects to look at: changed since the cursor, plus any the owner just matched (import their full history)
  const projects: Rec[] = [];
  for (let page = 1; page <= 20; page++) {
    const list = await cc(tok, "/projects", { modified_since: Math.max(0, since - 3600), per_page: 100, page });
    if (!Array.isArray(list) || !list.length) break;
    projects.push(...list); if (list.length < 100) break;
  }
  for (const [pid, m] of Object.entries(map)) if (m.pending && !projects.some((p) => String(p.id) === pid)) { try { projects.push(await cc(tok, `/projects/${pid}`)); } catch (_) { /* deleted in CompanyCam */ } }

  for (const p of projects) {
    if (Date.now() - t0 > RUN_MS) { budgetHit = true; break; }
    const pid = String(p.id);
    let m = map[pid];
    const raw = { name: p.name || "", address: p.address || {}, coordinates: p.coordinates || {} };
    if (!m) { const hit = matchProject(p, custs); m = map[pid] = { name: String(p.name || ""), address: projAddr(p), raw, customerId: hit?.id || "", how: hit?.how || "", at: Date.now() }; if (!hit) newUnmatched++; }
    else { m.name = String(p.name || m.name || ""); m.address = projAddr(p) || m.address; m.raw = raw; }
    if (!m.customerId || m.customerId === "ignore") continue;
    if (!custs.some((c) => c.id === m.customerId)) { m.customerId = ""; m.how = ""; continue; } // customer was deleted
    const start = m.pending ? 0 : Math.max(0, since - 3600);
    let page = 1, done = false;
    while (!done) {
      if (Date.now() - t0 > RUN_MS || copied >= PER_RUN) { budgetHit = true; break; }
      const photos = await cc(tok, `/projects/${pid}/photos`, { ...(start ? { start_date: start } : {}), per_page: 100, page });
      const list = (Array.isArray(photos) ? photos : []).filter((ph: Rec) => ph && ph.id && (!st.sinceStart || toMs(ph.captured_at || ph.created_at) >= st.sinceStart || m.pending === true));
      if (!list.length) { done = true; break; }
      const ids = list.map((ph: Rec) => "cc-" + ph.id);
      const { data: have } = await admin.from("photos").select("id").in("id", ids);
      const haveSet = new Set((have || []).map((r) => r.id));
      for (const ph of list) {
        if (haveSet.has("cc-" + ph.id)) continue;
        if (Date.now() - t0 > RUN_MS || copied >= PER_RUN) { budgetHit = true; break; }
        if (await copyPhoto(admin, ph, p, m.customerId, jobCache)) copied++;
      }
      if (budgetHit) break;
      if (photos.length < 100) done = true; else page++;
    }
    if (done && m.pending) delete m.pending;
  }
  // projects still waiting: try again, since customers get added and edited
  for (const m of Object.values(map)) {
    if (m.customerId || !m.raw) continue;
    const hit = matchProject(m.raw, custs);
    if (hit) { m.customerId = hit.id; m.how = hit.how; m.pending = "window"; } // photos from the chosen start date on
  }
  await putState(admin, "companycam:map", map);
  const unmatched = Object.values(map).filter((m) => !m.customerId).length;
  // only move the cursor forward once everything changed since it has been copied
  const next = { ...st, lastRun: Date.now(), lastError: null, cursor: budgetHit ? since : runStart, copiedTotal: (Number(st.copiedTotal) || 0) + copied, lastCopied: copied, behind: budgetHit, unmatched, projects: Object.keys(map).length };
  await putState(admin, "companycam:sync", next);
  if (copied) await admin.from("activity").insert({ user_id: null, tbl: "photos", row_id: "companycam", action: "insert", summary: `${copied} photo${copied === 1 ? "" : "s"} from CompanyCam` });
  return { ok: true, copied, behind: budgetHit, unmatched, newUnmatched };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  try {
    if (req.headers.get("x-sync-token") === SYNC_TOKEN) {
      const tok = await token(admin); if (!tok) return json({ skipped: "no token" });
      try { return json(await run(admin, tok)); }
      catch (e) { const st = (await getState(admin, "companycam:sync")) || {}; await putState(admin, "companycam:sync", { ...st, lastRun: Date.now(), lastError: (e as Error).message, lastErrorAt: Date.now() }); return json({ error: (e as Error).message }, 502); }
    }
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: { user } } = await admin.auth.getUser(jwt);
    if (!user) return json({ error: "Your sign-in expired. Sign in again." }, 401);
    const { data: me } = await admin.from("profiles").select("role,active").eq("id", user.id).single();
    if (!me || !me.active || !(me.role === "owner" || me.role === "office")) return json({ error: "Only the owner and office can use CompanyCam." }, 403);
    const owner = me.role === "owner";
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "status");
    const tok = await token(admin);

    if (action === "status") {
      const st = (await getState(admin, "companycam:sync")) || {};
      const map = ((await getState(admin, "companycam:map")) || {}) as Record<string, Rec>;
      const unmatched = Object.entries(map).filter(([, m]) => !m.customerId).map(([id, m]) => ({ id, name: m.name, address: m.address, at: m.at })).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200);
      const matched = Object.values(map).filter((m) => m.customerId && m.customerId !== "ignore").length;
      const ignored = Object.values(map).filter((m) => m.customerId === "ignore").length;
      return json({ ok: true, token: !!tok, enabled: !!st.enabled, paused: !!st.paused, sinceStart: st.sinceStart || null, lastRun: st.lastRun || null, lastError: st.lastError || null, copiedTotal: st.copiedTotal || 0, behind: !!st.behind, company: st.company || "", matched, ignored, unmatched });
    }
    if (action === "test") {
      const checks: Rec[] = [];
      checks.push({ label: "Access token entered", ok: !!tok, fix: tok ? undefined : "In CompanyCam, create an access token (Company settings → Integrations / Access Tokens) and save it here." });
      if (tok) {
        try {
          const co = await cc(tok, "/company");
          checks.push({ label: `CompanyCam accepted the token${co?.name ? ` (${co.name})` : ""}`, ok: true });
          const st = (await getState(admin, "companycam:sync")) || {};
          await putState(admin, "companycam:sync", { ...st, company: String(co?.name || st.company || "") });
          const pr = await cc(tok, "/projects", { per_page: 1 });
          checks.push({ label: Array.isArray(pr) && pr.length ? "Projects can be read" : "No projects found on this CompanyCam account", ok: Array.isArray(pr) && pr.length ? true : null });
          if (Array.isArray(pr) && pr.length) { const ph = await cc(tok, `/projects/${pr[0].id}/photos`, { per_page: 1 }); checks.push({ label: "Photos can be read", ok: Array.isArray(ph) }); }
          checks.push(st.enabled ? (st.lastError ? { label: "The last photo copy failed", ok: false, detail: st.lastError, fix: "Fix the problem above, then click Copy new photos now." } : { label: st.lastRun ? `Photo copying is running (last check ${Math.round((Date.now() - st.lastRun) / 60000)} min ago)` : "Photo copying starts within 10 minutes", ok: true })
            : { label: "Photo copying hasn't been started", ok: null, fix: "Pick how far back to go and click Start copying photos." });
        } catch (e) { checks.push({ label: "CompanyCam didn't accept the token", ok: false, detail: (e as Error).message, fix: "Create a new access token in CompanyCam and save it here." }); }
      }
      const result = { at: Date.now(), ok: !checks.some((c) => c.ok === false), checks };
      await putState(admin, "test:companycam", result);
      return json({ ok: true, result });
    }
    if (action === "start") {
      if (!owner) return json({ error: "Only the owner can start CompanyCam copying." }, 403);
      if (!tok) return json({ error: "Save the CompanyCam access token first." }, 400);
      const days = Math.max(1, Math.min(3650, Number(body.days) || 30));
      const st = (await getState(admin, "companycam:sync")) || {};
      const sinceStart = Date.now() - days * 864e5;
      await putState(admin, "companycam:sync", { ...st, enabled: true, paused: false, cursor: Math.floor(sinceStart / 1000), sinceStart, lastError: null, days });
      await admin.from("activity").insert({ user_id: user.id, tbl: "settings", row_id: "api", action: "update", summary: `Started copying CompanyCam photos (last ${days} days)` });
      try { return json({ ...(await run(admin, tok)), started: true }); } catch (e) { return json({ started: true, error: (e as Error).message }); }
    }
    if (action === "pause" || action === "resume") {
      if (!owner) return json({ error: "Only the owner can do that." }, 403);
      const st = (await getState(admin, "companycam:sync")) || {};
      await putState(admin, "companycam:sync", { ...st, paused: action === "pause" });
      return json({ ok: true });
    }
    if (action === "sync") {
      if (!tok) return json({ error: "Save the CompanyCam access token first." }, 400);
      try { return json(await run(admin, tok)); } catch (e) { const st = (await getState(admin, "companycam:sync")) || {}; await putState(admin, "companycam:sync", { ...st, lastRun: Date.now(), lastError: (e as Error).message }); return json({ error: (e as Error).message }, 502); }
    }
    if (action === "map") {
      const pid = String(body.projectId || ""), cid = String(body.customerId || "");
      const map = ((await getState(admin, "companycam:map")) || {}) as Record<string, Rec>;
      if (!map[pid]) return json({ error: "That CompanyCam project wasn't found. Refresh and try again." }, 404);
      if (cid && cid !== "ignore") { const { data } = await admin.from("customers").select("id").eq("id", cid).maybeSingle(); if (!data) return json({ error: "That customer wasn't found." }, 404); }
      map[pid] = { ...map[pid], customerId: cid, how: cid ? "manual" : "", pending: !!cid && cid !== "ignore" };
      await putState(admin, "companycam:map", map);
      return json({ ok: true });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || "Something went wrong on the server." }, 500);
  }
});
