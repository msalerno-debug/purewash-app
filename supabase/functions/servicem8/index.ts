// ServiceM8: one-time import of clients, jobs (with line items, notes, schedule) and job photos into PureWash.
//  POST (owner) {action:"preview"}                 counts what would come over, and how many clients match existing customers
//  POST (owner) {action:"start", photos:boolean}   begins the import; it continues in the background (cron every minute)
//  POST (owner) {action:"step"} | {action:"pause"} | {action:"status"} | {action:"undo"} | {action:"test"}
// The API key is saved in Settings → APIs (SERVICEM8_API_KEY). Records are created with ids "sm8-<uuid>" and marked
// importedFrom:"servicem8", so running it again only adds what's new and "undo" removes only what it created.
// Existing PureWash customers that match a ServiceM8 client (email, phone or street + ZIP) are linked, not duplicated:
// only their empty fields are filled in.
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";

const SYNC_TOKEN = "62121c15aea9d2371823252cf4ef07afd3500c80";
const API = "https://api.servicem8.com/api_1.0";
const STEP_MS = 90_000;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
type Rec = Record<string, any>;
class SError extends Error { status: number; constructor(m: string, s = 0) { super(m); this.status = s; } }

/* ---------- helpers ---------- */
const on = (v: unknown) => v === 1 || v === "1" || v === true;
const str = (v: unknown) => String(v ?? "").trim();
const sm8Date = (v: unknown) => { const s = str(v); return !s || s.startsWith("0000") ? "" : s; };
const dateOf = (v: unknown) => sm8Date(v).slice(0, 10);
const timeOf = (v: unknown) => { const s = sm8Date(v); const t = s.slice(11, 16); return t && t !== "00:00" ? t : ""; };
const msOf = (v: unknown) => { const s = sm8Date(v); if (!s) return 0; const t = Date.parse(s.replace(" ", "T") + (s.length <= 10 ? "T12:00:00" : "")); return isNaN(t) ? 0 : t; };
const digits = (p: unknown) => str(p).replace(/\D/g, "").slice(-10);
const fmtPhone = (p: unknown) => { const d = digits(p); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : str(p); };
const SUFFIX: Record<string, string> = { street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", lane: "ln", court: "ct", boulevard: "blvd", place: "pl", terrace: "ter", parkway: "pkwy", highway: "hwy", circle: "cir", north: "n", south: "s", east: "e", west: "w", route: "rt", rte: "rt" };
const normStreet = (s: unknown) => str(s).toLowerCase().replace(/[.,#]/g, " ").split(/\s+/).filter(Boolean).map((w) => SUFFIX[w] || w).join(" ");
const zip5 = (z: unknown) => str(z).replace(/\D/g, "").slice(0, 5);
// "12 Main St, Union NJ 07083" / "12 Main St\nUnion, NJ 07083" -> parts
function parseAddress(raw: unknown) {
  const s = str(raw).replace(/\r/g, ""); if (!s) return { street: "", city: "", state: "", zip: "" };
  const parts = s.split(/\n|,/).map((x) => x.trim()).filter(Boolean).filter((x) => !/^(usa|united states|us)$/i.test(x));
  if (parts.length === 1) {
    // one line with no commas: "5 Oak Street Cranford NJ 07016" -> split after the street type
    const m1 = parts[0].match(/^(.*?)\s+([A-Za-z]{2})\.?\s+(\d{5}(?:-\d{4})?)$/);
    if (m1) {
      const words = m1[1].split(/\s+/); let cut = -1;
      words.forEach((w, i) => { if (i > 0 && (SUFFIX[w.toLowerCase().replace(/\.$/, "")] || Object.values(SUFFIX).includes(w.toLowerCase().replace(/\.$/, "")))) cut = i; });
      return cut >= 0 && cut < words.length - 1 ? { street: words.slice(0, cut + 1).join(" "), city: words.slice(cut + 1).join(" "), state: m1[2].toUpperCase(), zip: m1[3] } : { street: m1[1], city: "", state: m1[2].toUpperCase(), zip: m1[3] };
    }
  }
  let zip = "", state = "", city = "";
  const last = parts.length > 1 ? parts.pop()! : "";
  const m = last.match(/^(.*?)\s*\b([A-Za-z]{2})\b\.?\s*(\d{5}(?:-\d{4})?)?$/);
  if (m) { state = m[2].toUpperCase(); zip = m[3] || ""; city = m[1].trim(); }
  else if (/^\d{5}/.test(last)) zip = last.slice(0, 5); else if (last) city = last;
  if (!city && parts.length > 1) city = parts.pop()!;
  return { street: parts.join(", "), city, state, zip };
}
async function getState(admin: SupabaseClient, key: string) { const { data } = await admin.from("sync_state").select("value").eq("key", key).maybeSingle(); return (data?.value ?? null) as Rec | null; }
async function putState(admin: SupabaseClient, key: string, value: unknown) { await admin.from("sync_state").upsert({ key, value, updated_at: new Date().toISOString() }); }
async function apiKey(admin: SupabaseClient) { const { data } = await admin.from("app_secrets").select("value").eq("key", "SERVICEM8_API_KEY").maybeSingle(); return str(data?.value ?? env("SERVICEM8_API_KEY")); }

async function sm8(key: string, path: string, cursor = "-1"): Promise<{ rows: Rec[]; next: string }> {
  const u = new URL(`${API}/${path}`); u.searchParams.set("cursor", cursor);
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(u, { headers: { "X-API-Key": key, Accept: "application/json" } });
    if (r.status === 429) { await new Promise((res) => setTimeout(res, 3000 * (attempt + 1))); continue; }
    if (r.status === 401) throw new SError("ServiceM8 didn't accept the API key. Create a new one in ServiceM8 (Settings → API Keys) and save it here.", 401);
    if (r.status === 403) throw new SError(`This ServiceM8 API key can't read ${path.replace(".json", "")} records. Check the key's permissions in ServiceM8.`, 403);
    if (!r.ok) throw new SError(`ServiceM8 returned error ${r.status} for ${path}.`, r.status);
    const rows = await r.json().catch(() => []);
    return { rows: Array.isArray(rows) ? rows : [], next: r.headers.get("x-next-cursor") || "" };
  }
  throw new SError("ServiceM8 is rate-limiting requests. The import will continue on its next run.", 429);
}
async function all(key: string, path: string, keep: (r: Rec) => boolean = (r) => on(r.active)) {
  const out: Rec[] = []; let cursor = "-1";
  for (let i = 0; i < 200; i++) { const { rows, next } = await sm8(key, path, cursor); out.push(...rows.filter(keep)); if (!next || !rows.length) break; cursor = next; }
  return out;
}
async function upsertDocs(admin: SupabaseClient, table: string, rows: Rec[]) {
  // one row per id: Postgres can't update the same row twice in one statement
  rows = [...new Map(rows.map((r) => [r.id, r])).values()];
  for (let i = 0; i < rows.length; i += 250) { const { error } = await admin.rpc("bulk_upsert_docs", { p_table: table, p_rows: rows.slice(i, i + 250) }); if (error) throw new SError(`Couldn't save ${table}: ${error.message}`); }
}
async function loadAll(admin: SupabaseClient, table: string): Promise<{ id: string; d: Rec }[]> {
  const out: { id: string; d: Rec }[] = []; let from = 0;
  for (;;) { const { data, error } = await admin.from(table).select("id,data").range(from, from + 999); if (error) throw new SError(error.message); (data || []).forEach((r) => out.push({ id: r.id, d: r.data as Rec })); if (!data || data.length < 1000) break; from += 1000; }
  return out;
}

/* ---------- clients -> customers ---------- */
function contactFor(cs: Rec[]) {
  return cs.find((c) => on(c.is_primary_contact)) || cs.find((c) => /job/i.test(str(c.type))) || cs.find((c) => str(c.email) || str(c.mobile) || str(c.phone)) || cs[0] || null;
}
function customerFrom(co: Rec, contacts: Rec[]) {
  const ct = contactFor(contacts) || {};
  const indiv = on(co.is_individual);
  let first = str(ct.first), last = str(ct.last);
  if (!first && !last && indiv) { const n = str(co.name).split(/\s+/); if (n.length > 1) { last = n.pop()!; first = n.join(" "); } else first = n[0] || ""; }
  const pa = str(co.address_street) ? { street: str(co.address_street), city: str(co.address_city), state: str(co.address_state).toUpperCase(), zip: str(co.address_postcode) } : parseAddress(co.address);
  const notes = [str(co.notes)].filter(Boolean);
  const extra = contacts.filter((c) => c !== ct && (str(c.first) || str(c.last))).map((c) => `${[c.first, c.last].map(str).filter(Boolean).join(" ")}${str(c.type) ? ` (${str(c.type).toLowerCase()})` : ""}${digits(c.mobile || c.phone) ? " " + fmtPhone(c.mobile || c.phone) : ""}${str(c.email) ? " " + str(c.email) : ""}`);
  if (extra.length) notes.push("Other contacts: " + extra.join("; "));
  return {
    firstName: first, lastName: last, name: [first, last].filter(Boolean).join(" ") || str(co.name), company: indiv ? "" : str(co.name),
    phone: fmtPhone(ct.mobile || ct.phone || co.phone || co.mobile || ""), email: str(ct.email || co.email), street: pa.street, city: pa.city, state: pa.state, zip: pa.zip,
    type: indiv ? "Residential" : "Commercial", notes: notes.join("\n\n"), website: str(co.website),
  };
}
function findExisting(existing: { id: string; d: Rec }[], uuid: string, c: Rec) {
  // a customer already linked to another ServiceM8 client can't be claimed again (two clients sharing a phone or email)
  const by = (f: (d: Rec) => boolean) => { const h = existing.filter((e) => !e.d.sm8Uuid && f(e.d)); return h.length === 1 ? h[0] : null; };
  return existing.find((e) => e.d.sm8Uuid === uuid)
    || (c.email ? by((d) => str(d.email).toLowerCase() === c.email.toLowerCase()) : null)
    || (digits(c.phone).length === 10 ? by((d) => digits(d.phone) === digits(c.phone)) : null)
    || (c.street && zip5(c.zip) ? by((d) => normStreet(d.street) === normStreet(c.street) && zip5(d.zip) === zip5(c.zip)) : null);
}
async function doClients(admin: SupabaseClient, key: string, st: Rec) {
  const [companies, contacts, existing] = await Promise.all([all(key, "company.json"), all(key, "companycontact.json"), loadAll(admin, "customers")]);
  const byCo = new Map<string, Rec[]>(); contacts.forEach((c) => { const k = str(c.company_uuid); if (!byCo.has(k)) byCo.set(k, []); byCo.get(k)!.push(c); });
  const creates: Rec[] = [], merges: Rec[] = [];
  for (const co of companies) {
    const uuid = str(co.uuid); if (!uuid) continue;
    const c = customerFrom(co, byCo.get(uuid) || []);
    if (!c.name && !c.company && !c.street) continue;
    const hit = findExisting(existing, uuid, c);
    if (hit) {
      if (hit.d.sm8Uuid === uuid) continue; // already linked on an earlier run
      const d = { ...hit.d, sm8Uuid: uuid };
      for (const k of ["firstName", "lastName", "company", "phone", "email", "street", "city", "state", "zip"]) if (!str(d[k]) && c[k as keyof typeof c]) d[k] = c[k as keyof typeof c];
      if (c.notes && !str(d.notes).includes(c.notes)) d.notes = [str(d.notes), "From ServiceM8:\n" + c.notes].filter(Boolean).join("\n\n");
      d.updatedAt = Date.now(); hit.d = d; merges.push({ id: hit.id, data: d });
    } else {
      const id = "sm8-" + uuid;
      const d = { ...c, status: "Active", tags: ["ServiceM8"], billingSame: true, createdAt: msOf(co.edit_date) || Date.now(), updatedAt: Date.now(), sm8Uuid: uuid, importedFrom: "servicem8", lat: null, lng: null };
      creates.push({ id, data: d }); existing.push({ id, d });
    }
  }
  await upsertDocs(admin, "customers", [...creates, ...merges]);
  st.counts.custNew += creates.length; st.counts.custMerged += merges.length;
  st.phase = "jobs";
}

/* ---------- jobs ---------- */
const STATUS: Record<string, string> = { quote: "Quoted", "work order": "Scheduled", completed: "Completed", unsuccessful: "Cancelled" };
async function doJobs(admin: SupabaseClient, key: string, st: Rec) {
  const [jobs, materials, notes, acts, staff, custs, existingJobs] = await Promise.all([
    all(key, "job.json"), all(key, "jobmaterial.json"), all(key, "note.json"), all(key, "jobactivity.json"), all(key, "staff.json"), loadAll(admin, "customers"), loadAll(admin, "jobs"),
  ]);
  const custBy = new Map(custs.filter((c) => c.d.sm8Uuid).map((c) => [String(c.d.sm8Uuid), c]));
  const have = new Set(existingJobs.filter((j) => j.d.sm8Uuid).map((j) => String(j.d.sm8Uuid)));
  const staffName = new Map(staff.map((s) => [str(s.uuid), [s.first, s.last].map(str).filter(Boolean).join(" ")]));
  const group = <T extends Rec>(list: T[], k: string) => { const m = new Map<string, T[]>(); list.forEach((x) => { const v = str(x[k]); if (!m.has(v)) m.set(v, []); m.get(v)!.push(x); }); return m; };
  const matBy = group(materials, "job_uuid"), noteBy = group(notes.filter((n) => !str(n.related_object) || /job/i.test(str(n.related_object))), "related_object_uuid"), actBy = group(acts, "job_uuid");
  const rows: Rec[] = []; const custUpdates = new Map<string, Rec>();
  for (const j of jobs) {
    const uuid = str(j.uuid); if (!uuid || have.has(uuid)) continue;
    const cu = custBy.get(str(j.company_uuid));
    if (!cu) { st.counts.jobsSkipped++; continue; }
    const status = STATUS[str(j.status).toLowerCase()] || "Completed";
    const sched = (actBy.get(uuid) || []).filter((a) => on(a.activity_was_scheduled) || sm8Date(a.start_date)).sort((a, b) => msOf(a.start_date) - msOf(b.start_date));
    const first = sched[0];
    let date = dateOf(first?.start_date) || dateOf(j.date) || (status === "Completed" ? dateOf(j.completion_date) : "");
    let time = timeOf(first?.start_date) || timeOf(j.date);
    if (status === "Quoted" && !first) { date = dateOf(j.date) && msOf(j.date) > Date.now() ? dateOf(j.date) : ""; if (!date) time = ""; }
    const crew = [...new Set(sched.map((a) => staffName.get(str(a.staff_uuid)) || "").filter(Boolean))].join(", ");
    const hours = sched.reduce((h, a) => { const s = msOf(a.start_date), e = msOf(a.end_date); return h + (s && e > s ? (e - s) / 36e5 : 0); }, 0);
    const mats = (matBy.get(uuid) || []).sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    let items = mats.map((m) => ({ desc: str(m.name).split("\n")[0].slice(0, 200) || "Service", details: str(m.name).split("\n").slice(1).join("\n"), qty: Number(m.quantity) || 1, rate: Math.round((Number(m.price) || 0) * 100) / 100 })).filter((i) => i.desc || i.rate);
    const total = Number(j.total_invoice_amount) || 0;
    if (!items.length) items = [{ desc: str(j.job_description).split("\n")[0].slice(0, 120) || `ServiceM8 job ${str(j.generated_job_id)}`.trim(), details: "", qty: 1, rate: Math.round(total * 100) / 100 }];
    const noteText = [
      str(j.job_description) && `Job description:\n${str(j.job_description)}`,
      str(j.work_done_description) && `Work done:\n${str(j.work_done_description)}`,
      ...(noteBy.get(uuid) || []).sort((a, b) => msOf(a.create_date) - msOf(b.create_date)).map((n) => `${dateOf(n.create_date) ? dateOf(n.create_date) + ": " : ""}${str(n.note)}`),
      str(j.generated_job_id) && `ServiceM8 job #${str(j.generated_job_id)}${total ? ` · invoiced total $${total.toFixed(2)}` : ""}`,
    ].filter(Boolean).join("\n\n");
    const d: Rec = { customerId: cu.id, date, time, status, crew, hours: hours ? Math.round(hours * 100) / 100 : "", notes: noteText, items,
      createdAt: msOf(j.quote_date) || msOf(j.date) || Date.now(), updatedAt: Date.now(), sm8Uuid: uuid, sm8Number: str(j.generated_job_id), importedFrom: "servicem8" };
    if (status === "Completed") d.completedAt = msOf(j.completion_date) || msOf(first?.end_date) || msOf(j.date) || Date.now();
    if (status === "Quoted") d.quotedAt = msOf(j.quote_date) || d.createdAt;
    rows.push({ id: "sm8-" + uuid, data: d });
    // fill in a map point for customers that don't have one (helps Street View, CompanyCam and Bouncie matching)
    const lat = Number(j.lat), lng = Number(j.lng);
    if (lat && lng && (cu.d.lat == null || cu.d.lat === "") && !custUpdates.has(cu.id)) custUpdates.set(cu.id, { id: cu.id, data: { ...cu.d, lat, lng } });
  }
  await upsertDocs(admin, "jobs", rows);
  await upsertDocs(admin, "customers", [...custUpdates.values()]);
  st.counts.jobsNew += rows.length;
  st.phase = st.opts.photos ? "photos-list" : "done";
}

/* ---------- photos ---------- */
const IMG = /\.(jpe?g|png|gif|webp|heic|heif)$/i;
async function doPhotoList(admin: SupabaseClient, key: string, st: Rec) {
  const atts = await all(key, "attachment.json", (a) => on(a.active) && (IMG.test(str(a.file_type)) || IMG.test(str(a.attachment_name))) && /^(job|company)$/i.test(str(a.related_object)));
  const { data: have } = await admin.from("photos").select("id").like("id", "sm8-%");
  const done = new Set((have || []).map((r) => r.id));
  st.queue = atts.filter((a) => !done.has("sm8-" + str(a.uuid))).map((a) => ({ u: str(a.uuid), o: str(a.related_object).toLowerCase(), r: str(a.related_object_uuid), n: str(a.attachment_name).slice(0, 200), t: str(a.file_type), at: msOf(a.timestamp) || msOf(a.edit_date) }));
  st.qi = 0; st.counts.photosTotal = st.queue.length;
  st.phase = st.queue.length ? "photos" : "done";
}
async function doPhotos(admin: SupabaseClient, key: string, st: Rec, t0: number) {
  const custs = await loadAll(admin, "customers"); const jobs = await loadAll(admin, "jobs");
  const custBy = new Map(custs.filter((c) => c.d.sm8Uuid).map((c) => [String(c.d.sm8Uuid), c.id]));
  const jobBy = new Map(jobs.filter((j) => j.d.sm8Uuid).map((j) => [String(j.d.sm8Uuid), { id: j.id, customerId: String(j.d.customerId || "") }]));
  while (st.qi < st.queue.length && Date.now() - t0 < STEP_MS) {
    const a = st.queue[st.qi++];
    try {
      const jb = a.o === "job" ? jobBy.get(a.r) : null; const customerId = jb ? jb.customerId : custBy.get(a.r) || "";
      if (!customerId) { st.counts.photosSkipped++; continue; }
      let r = await fetch(`${API}/Attachment/${a.u}.file`, { headers: { "X-API-Key": key }, redirect: "manual" });
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) r = await fetch(r.headers.get("location")!);
      if (r.status === 429) { st.qi--; await new Promise((res) => setTimeout(res, 3000)); continue; }
      if (!r.ok) { st.counts.photoErrors++; continue; }
      const ext = (a.t || a.n.match(/\.\w+$/)?.[0] || ".jpg").toLowerCase();
      const type = (r.headers.get("content-type") || "").split(";")[0] || (ext === ".png" ? "image/png" : "image/jpeg");
      const bytes = new Uint8Array(await r.arrayBuffer());
      const assetId = crypto.randomUUID().replace(/-/g, "");
      const up = await admin.storage.from("photos").upload(assetId, bytes, { contentType: /^image\//.test(type) ? type : "image/jpeg", upsert: false });
      if (up.error) { st.counts.photoErrors++; continue; }
      const nm = a.n.toLowerCase();
      const doc = { jobId: jb ? jb.id : "", customerId, kind: /\bafter\b/.test(nm) ? "after" : /\bbefore\b/.test(nm) ? "before" : "", assetId, caption: IMG.test(a.n) || /^photo\b/i.test(a.n) ? "" : a.n,
        createdAt: a.at || Date.now(), by: "", source: "servicem8", sm8Uuid: a.u, importedFrom: "servicem8" };
      await upsertDocs(admin, "photos", [{ id: "sm8-" + a.u, data: doc }]);
      st.counts.photos++;
    } catch (_) { st.counts.photoErrors++; }
  }
  if (st.qi >= st.queue.length) { st.phase = "done"; st.queue = []; }
}

/* ---------- running the import ---------- */
async function step(admin: SupabaseClient, key: string) {
  const t0 = Date.now();
  const st = (await getState(admin, "servicem8:import")) as Rec | null;
  if (!st || st.status !== "running") return st;
  // only one step at a time (the page and the background job can both ask)
  if (st.lockUntil && st.lockUntil > Date.now()) return { ...st, busy: true };
  st.lockUntil = Date.now() + 150_000; await putState(admin, "servicem8:import", st);
  try {
    while (st.phase !== "done" && Date.now() - t0 < STEP_MS) {
      if (st.phase === "clients") await doClients(admin, key, st);
      else if (st.phase === "jobs") await doJobs(admin, key, st);
      else if (st.phase === "photos-list") await doPhotoList(admin, key, st);
      else if (st.phase === "photos") await doPhotos(admin, key, st, t0);
      else st.phase = "done";
      await putState(admin, "servicem8:import", { ...st, lockUntil: Date.now() + 150_000 });
    }
    if (st.phase === "done") {
      st.status = "done"; st.finishedAt = Date.now();
      const c = st.counts;
      await admin.from("activity").insert({ user_id: st.by || null, tbl: "settings", row_id: "servicem8", action: "insert", summary: `ServiceM8 import: ${c.custNew} new customers, ${c.custMerged} linked, ${c.jobsNew} jobs, ${c.photos} photos` });
    }
    st.error = null;
  } catch (e) {
    st.status = (e as SError).status === 429 ? "running" : "error"; st.error = (e as Error).message;
  }
  st.lockUntil = 0; st.updatedAt = Date.now();
  await putState(admin, "servicem8:import", st);
  return st;
}
const publicState = (st: Rec | null) => st ? { status: st.status, phase: st.phase, counts: st.counts, opts: st.opts, startedAt: st.startedAt, finishedAt: st.finishedAt || null, error: st.error || null, qi: st.qi || 0, queued: (st.queue || []).length, busy: !!st.busy } : null;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  try {
    if (req.headers.get("x-sync-token") === SYNC_TOKEN) {
      const st = await getState(admin, "servicem8:import");
      if (!st || st.status !== "running") return json({ skipped: "no import running" });
      const key = await apiKey(admin); if (!key) return json({ skipped: "no key" });
      return json(publicState(await step(admin, key)));
    }
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: { user } } = await admin.auth.getUser(jwt);
    if (!user) return json({ error: "Your sign-in expired. Sign in again." }, 401);
    const { data: me } = await admin.from("profiles").select("role,active").eq("id", user.id).single();
    if (!me || !me.active || me.role !== "owner") return json({ error: "Only the owner can import from ServiceM8." }, 403);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "status");
    const key = await apiKey(admin);

    if (action === "status") return json({ ok: true, key: !!key, import: publicState(await getState(admin, "servicem8:import")), preview: await getState(admin, "servicem8:preview") });
    if (!key && action !== "undo") return json({ error: "Save the ServiceM8 API key first." }, 400);

    if (action === "test") {
      const checks: Rec[] = [{ label: "API key entered", ok: true }];
      try {
        const { rows } = await sm8(key, "company.json");
        checks.push({ label: "ServiceM8 accepted the API key", ok: true });
        checks.push({ label: rows.length ? "Clients can be read" : "No clients found on this ServiceM8 account", ok: rows.length ? true : null });
        for (const p of ["job.json", "attachment.json"]) { try { await sm8(key, p); checks.push({ label: p === "job.json" ? "Jobs can be read" : "Photos and attachments can be read", ok: true }); } catch (e) { checks.push({ label: `${p === "job.json" ? "Jobs" : "Attachments"} can't be read`, ok: false, detail: (e as Error).message }); } }
      } catch (e) { checks.push({ label: "ServiceM8 didn't accept the API key", ok: false, detail: (e as Error).message, fix: "In ServiceM8 go to Settings → API Keys, create a key, and save it here." }); }
      const result = { at: Date.now(), ok: !checks.some((c) => c.ok === false), checks };
      await putState(admin, "test:servicem8", result);
      return json({ ok: true, result });
    }
    if (action === "preview") {
      const [companies, contacts, jobs, atts, existing] = await Promise.all([all(key, "company.json"), all(key, "companycontact.json"), all(key, "job.json"), all(key, "attachment.json", (a) => on(a.active) && (IMG.test(str(a.file_type)) || IMG.test(str(a.attachment_name))) && /^(job|company)$/i.test(str(a.related_object))), loadAll(admin, "customers")]);
      const byCo = new Map<string, Rec[]>(); contacts.forEach((c) => { const k = str(c.company_uuid); if (!byCo.has(k)) byCo.set(k, []); byCo.get(k)!.push(c); });
      let match = 0, already = 0; const samples: Rec[] = [];
      for (const co of companies) { const c = customerFrom(co, byCo.get(str(co.uuid)) || []); const hit = findExisting(existing, str(co.uuid), c); if (hit) { if (hit.d.sm8Uuid === str(co.uuid)) already++; else { match++; hit.d = { ...hit.d, sm8Uuid: str(co.uuid) }; if (samples.length < 5) samples.push({ sm8: str(co.name), ours: [hit.d.lastName, hit.d.firstName].filter(Boolean).join(", ") || hit.d.company || hit.d.name }); } } }
      const byStatus: Record<string, number> = {}; jobs.forEach((j) => { const s = STATUS[str(j.status).toLowerCase()] || "Completed"; byStatus[s] = (byStatus[s] || 0) + 1; });
      const pv = { at: Date.now(), clients: companies.length, contacts: contacts.length, matchExisting: match, alreadyLinked: already, jobs: jobs.length, byStatus, photos: atts.length, samples };
      await putState(admin, "servicem8:preview", pv);
      return json({ ok: true, preview: pv });
    }
    if (action === "start") {
      const cur = await getState(admin, "servicem8:import");
      if (cur && cur.status === "running") return json({ ok: true, import: publicState(cur) });
      const st = { status: "running", phase: "clients", opts: { photos: body.photos !== false }, counts: { custNew: 0, custMerged: 0, jobsNew: 0, jobsSkipped: 0, photos: 0, photosTotal: 0, photosSkipped: 0, photoErrors: 0 }, startedAt: Date.now(), by: user.id, queue: [], qi: 0 };
      await putState(admin, "servicem8:import", st);
      return json({ ok: true, import: publicState(await step(admin, key)) });
    }
    if (action === "step") return json({ ok: true, import: publicState(await step(admin, key)) });
    if (action === "pause" || action === "resume") {
      const st = await getState(admin, "servicem8:import"); if (!st) return json({ error: "No import to " + action + "." }, 400);
      if (action === "pause" && st.status === "running") st.status = "paused";
      if (action === "resume" && (st.status === "paused" || st.status === "error")) { st.status = "running"; st.error = null; st.lockUntil = 0; }
      await putState(admin, "servicem8:import", st);
      return json({ ok: true, import: publicState(action === "resume" ? await step(admin, key) : st) });
    }
    if (action === "undo") {
      const st = await getState(admin, "servicem8:import");
      if (st && st.status === "running") return json({ error: "Pause the import before undoing it." }, 400);
      // photos first (and their files), then jobs, then customers that nothing else still points at
      const ph = (await loadAll(admin, "photos")).filter((p) => p.d.importedFrom === "servicem8");
      for (let i = 0; i < ph.length; i += 100) { const chunk = ph.slice(i, i + 100); await admin.storage.from("photos").remove(chunk.map((p) => String(p.d.assetId)).filter(Boolean)); await admin.from("photos").delete().in("id", chunk.map((p) => p.id)); }
      const jobs = await loadAll(admin, "jobs");
      const jobIds = jobs.filter((j) => j.d.importedFrom === "servicem8" && !j.d.invoiceId).map((j) => j.id);
      for (let i = 0; i < jobIds.length; i += 200) await admin.from("jobs").delete().in("id", jobIds.slice(i, i + 200));
      const left = new Set(jobs.filter((j) => !jobIds.includes(j.id)).map((j) => String(j.d.customerId)));
      const invs = await loadAll(admin, "invoices"); invs.forEach((v) => left.add(String(v.d.customerId)));
      (await loadAll(admin, "photos")).forEach((p) => left.add(String(p.d.customerId)));
      const custs = (await loadAll(admin, "customers")).filter((c) => c.d.importedFrom === "servicem8");
      const del = custs.filter((c) => !left.has(c.id)).map((c) => c.id);
      for (let i = 0; i < del.length; i += 200) await admin.from("customers").delete().in("id", del.slice(i, i + 200));
      await putState(admin, "servicem8:import", null);
      await admin.from("activity").insert({ user_id: user.id, tbl: "settings", row_id: "servicem8", action: "delete", summary: `Undid ServiceM8 import: removed ${del.length} customers, ${jobIds.length} jobs, ${ph.length} photos` });
      return json({ ok: true, removed: { customers: del.length, keptCustomers: custs.length - del.length, jobs: jobIds.length, photos: ph.length } });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || "Something went wrong on the server." }, 500);
  }
});
