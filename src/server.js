import express from "express";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, q, one, all } from "./db.js";
import { initCrypto, encrypt, decrypt, sha256, randomToken } from "./crypto.js";
import { TYPES, publicTypes } from "./channels.js";
import { startScheduler, nowIST } from "./scheduler.js";

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const PROD = process.env.NODE_ENV === "production" || !!process.env.RAILWAY_ENVIRONMENT;

export const PLANS = {
  free: { label: "Free", price: 0, channels: 3, postsPerMonth: 30, automations: 0, ai: 0, api: false },
  starter: { label: "Starter", price: 49900, channels: 50, postsPerMonth: Infinity, automations: 2, ai: 0, api: false },
  growth: { label: "Growth", price: 149900, channels: 100, postsPerMonth: Infinity, automations: 50, ai: 300, api: false },
  agency: { label: "Agency / API", price: 499900, channels: 500, postsPerMonth: Infinity, automations: 500, ai: 1000, api: true },
};

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const clean = (v, n = 500) => String(v ?? "").trim().slice(0, n);
const isUrl = (s) => !s || /^https?:\/\/\S+$/i.test(s);

const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now(), list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now); hits.set(key, list);
  if (list.length > max) fail(429, "Too many tries. Please wait a while and try again.");
}
setInterval(() => hits.clear(), 3600_000).unref();

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}
function setSession(res, token, maxAgeSec) {
  res.setHeader("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${PROD ? "; Secure" : ""}`);
}

function effectivePlan(ws) {
  if (ws.plan !== "free" && ws.plan_until && new Date(ws.plan_until) < new Date()) return "free";
  return PLANS[ws.plan] ? ws.plan : "free";
}

async function loadUser(req) {
  const sid = cookies(req).sid;
  if (!sid) return null;
  const row = await one(
    `SELECT u.id, u.email, u.name, w.id AS ws_id, w.name AS ws_name, w.plan, w.plan_until
     FROM sessions s JOIN users u ON u.id = s.user_id JOIN workspaces w ON w.owner_id = u.id
     WHERE s.token_hash = $1 AND s.expires_at > now() ORDER BY w.id LIMIT 1`, [sha256(sid)]);
  if (!row) return null;
  return { id: row.id, email: row.email, name: row.name, ws: { id: row.ws_id, name: row.ws_name, plan: row.plan, plan_until: row.plan_until } };
}
const auth = wrap(async (req, res, next) => {
  req.user = await loadUser(req);
  if (!req.user) fail(401, "Please log in.");
  next();
});

// ---------- core actions shared by the dashboard and the API ----------
async function createPost(wsId, plan, body, source) {
  const text = clean(body.text, 5000);
  const link = clean(body.link, 1000) || null;
  const image_url = clean(body.image_url, 1000) || null;
  const video_url = clean(body.video_url, 1000) || null;
  if (!text) fail(400, "Write something to post.");
  if (!isUrl(link) || !isUrl(image_url) || !isUrl(video_url)) fail(400, "Links, image and video URLs must start with http:// or https://");

  const owned = await all("SELECT id, type, name FROM channels WHERE workspace_id=$1", [wsId]);
  const wanted = Array.isArray(body.channels) ? body.channels : [];
  const ids = [...new Set(wanted.flatMap((w) => owned.filter((c) => String(c.id) === String(w) || c.type === w || c.name === w).map((c) => c.id)))];
  if (!ids.length) fail(400, "Choose at least one connected channel.");
  const chosen = owned.filter((c) => ids.includes(c.id));
  const needImg = chosen.filter((c) => TYPES[c.type].needs === "image"), needVid = chosen.filter((c) => TYPES[c.type].needs === "video");
  if (!image_url && needImg.length) fail(400, `${needImg.map((c) => c.name).join(", ")} need an image URL.`);
  if (!video_url && needVid.length) fail(400, `${needVid.map((c) => c.name).join(", ")} need a video URL.`);
  const audience = clean(body.audience, 100) || null;
  if (chosen.some((c) => TYPES[c.type].broadcast) && !audience) fail(400, "Choose a contact list for WhatsApp or email broadcasts.");

  const limit = PLANS[plan].postsPerMonth;
  if (limit !== Infinity) {
    const { n } = await one("SELECT count(*)::int AS n FROM posts WHERE workspace_id=$1 AND created_at >= date_trunc('month', now())", [wsId]);
    if (n >= limit) fail(402, `The Free plan includes ${limit} posts a month. Upgrade to post more.`);
  }
  let runAt = new Date();
  if (body.schedule_at) {
    runAt = new Date(body.schedule_at);
    if (isNaN(runAt)) fail(400, "schedule_at is not a valid date.");
  }
  return one(
    `INSERT INTO posts (workspace_id, text, link, image_url, video_url, channel_ids, audience_list, status, run_at, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'scheduled',$8,$9) RETURNING *`,
    [wsId, text, link, image_url, video_url, ids, audience, runAt, source]);
}

async function postWithDeliveries(wsId, id) {
  const p = await one("SELECT * FROM posts WHERE id=$1 AND workspace_id=$2", [id, wsId]);
  if (!p) return null;
  p.deliveries = await all("SELECT channel_id, channel_name, status, detail, updated_at FROM deliveries WHERE post_id=$1 ORDER BY id", [id]);
  return p;
}

// ---------- auth ----------
app.post("/api/auth/signup", wrap(async (req, res) => {
  rateLimit(`signup:${req.ip}`, 10, 3600_000);
  const email = clean(req.body.email, 200).toLowerCase(), name = clean(req.body.name, 100), password = String(req.body.password || "");
  const business = clean(req.body.business, 100) || `${name || "My"} business`;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, "Please enter a valid email address.");
  if (password.length < 8) fail(400, "Use a password of at least 8 characters.");
  if (await one("SELECT 1 FROM users WHERE email=$1", [email])) fail(409, "An account with this email already exists. Log in instead.");
  const u = await one("INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id", [email, name, await bcrypt.hash(password, 10)]);
  await q("INSERT INTO workspaces (owner_id, name) VALUES ($1,$2)", [u.id, business]);
  const token = randomToken();
  await q("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 days')", [sha256(token), u.id]);
  setSession(res, token, 30 * 86400);
  res.json({ ok: true });
}));

app.post("/api/auth/login", wrap(async (req, res) => {
  rateLimit(`login:${req.ip}`, 20, 900_000);
  const email = clean(req.body.email, 200).toLowerCase();
  const u = await one("SELECT id, password_hash FROM users WHERE email=$1", [email]);
  if (!u || !(await bcrypt.compare(String(req.body.password || ""), u.password_hash))) fail(401, "Email or password is wrong.");
  const token = randomToken();
  await q("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 days')", [sha256(token), u.id]);
  setSession(res, token, 30 * 86400);
  res.json({ ok: true });
}));

app.post("/api/auth/logout", wrap(async (req, res) => {
  const sid = cookies(req).sid;
  if (sid) await q("DELETE FROM sessions WHERE token_hash=$1", [sha256(sid)]);
  setSession(res, "", 0);
  res.json({ ok: true });
}));

app.get("/api/me", auth, wrap(async (req, res) => {
  const plan = effectivePlan(req.user.ws);
  const usage = await one("SELECT count(*)::int AS posts FROM posts WHERE workspace_id=$1 AND created_at >= date_trunc('month', now())", [req.user.ws.id]);
  res.json({
    user: { email: req.user.email, name: req.user.name },
    workspace: { name: req.user.ws.name, plan, plan_until: req.user.ws.plan_until },
    limits: { ...PLANS[plan], postsPerMonth: PLANS[plan].postsPerMonth === Infinity ? null : PLANS[plan].postsPerMonth },
    usage: { ...usage, ai: (await one("SELECT posts FROM ai_usage WHERE workspace_id=$1 AND month=to_char(now(),'YYYY-MM')", [req.user.ws.id]))?.posts || 0 },
    ai: !!process.env.ANTHROPIC_API_KEY, plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { label: v.label, price: v.price }])),
    types: publicTypes(), payments: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    today: nowIST(),
  });
}));

// ---------- channels ----------
app.get("/api/channels", auth, wrap(async (req, res) => {
  res.json(await all("SELECT id, type, name, created_at FROM channels WHERE workspace_id=$1 ORDER BY id", [req.user.ws.id]));
}));

app.post("/api/channels", auth, wrap(async (req, res) => {
  const type = clean(req.body.type, 30), t = TYPES[type];
  if (!t) fail(400, "Unknown channel type.");
  const plan = effectivePlan(req.user.ws);
  const { n } = await one("SELECT count(*)::int AS n FROM channels WHERE workspace_id=$1", [req.user.ws.id]);
  if (n >= PLANS[plan].channels) fail(402, `Your plan allows ${PLANS[plan].channels} channels. Upgrade to add more.`);
  const config = {};
  for (const [key, label, , optional] of t.fields) {
    config[key] = clean(req.body.config?.[key], 4000);
    if (!config[key] && !optional) fail(400, `${label} is required.`);
  }
  let check;
  try { check = await t.test(config); } catch (e) { fail(400, `Could not connect: ${e.message}`); }
  const name = clean(req.body.name, 80) || t.label;
  const row = await one("INSERT INTO channels (workspace_id, type, name, config_enc) VALUES ($1,$2,$3,$4) RETURNING id, type, name", [req.user.ws.id, type, name, encrypt(config)]);
  res.json({ ...row, check });
}));

app.post("/api/channels/:id/test", auth, wrap(async (req, res) => {
  const ch = await one("SELECT * FROM channels WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  if (!ch) fail(404, "Channel not found.");
  try { res.json({ ok: true, check: await TYPES[ch.type].test(decrypt(ch.config_enc)) }); } catch (e) { fail(400, `Connection failed: ${e.message}`); }
}));

app.delete("/api/channels/:id", auth, wrap(async (req, res) => {
  await q("DELETE FROM channels WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  res.json({ ok: true });
}));

// ---------- contacts ----------
app.get("/api/contacts", auth, wrap(async (req, res) => {
  res.json(await all(
    `SELECT list, count(*)::int AS total, count(nullif(phone,''))::int AS phones, count(nullif(email,''))::int AS emails
     FROM contacts WHERE workspace_id=$1 GROUP BY list ORDER BY list`, [req.user.ws.id]));
}));

// Body: { list, rows: "name, phone, email" one per line }
app.post("/api/contacts", auth, wrap(async (req, res) => {
  const list = clean(req.body.list, 60);
  if (!list) fail(400, "Give the list a name.");
  const lines = String(req.body.rows || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 5000);
  const rows = [];
  for (const line of lines) {
    const parts = line.split(/[,\t;]/).map((s) => s.trim());
    let name = "", phone = "", email = "";
    for (const p of parts) {
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p)) email = p.toLowerCase();
      else if (p.replace(/\D/g, "").length >= 10 && /^[+\d\s()-]+$/.test(p)) phone = p.replace(/[^\d+]/g, "");
      else if (!name) name = p;
    }
    if (phone && !phone.startsWith("+") && phone.replace(/\D/g, "").length === 10) phone = "+91" + phone;
    if (phone || email) rows.push([name.slice(0, 100), phone, email]);
  }
  if (!rows.length) fail(400, "No phone numbers or email addresses found. Put one contact per line: name, phone, email.");
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500), vals = [], params = [req.user.ws.id, list];
    chunk.forEach((r, j) => { vals.push(`($1,$2,$${3 + j * 3},$${4 + j * 3},$${5 + j * 3})`); params.push(...r); });
    await q(`INSERT INTO contacts (workspace_id, list, name, phone, email) VALUES ${vals.join(",")}`, params);
  }
  res.json({ ok: true, added: rows.length, skipped: lines.length - rows.length });
}));

app.delete("/api/contacts/:list", auth, wrap(async (req, res) => {
  await q("DELETE FROM contacts WHERE workspace_id=$1 AND list=$2", [req.user.ws.id, req.params.list]);
  res.json({ ok: true });
}));

// ---------- posts ----------
app.get("/api/posts", auth, wrap(async (req, res) => {
  const posts = await all("SELECT * FROM posts WHERE workspace_id=$1 ORDER BY run_at DESC LIMIT 100", [req.user.ws.id]);
  const ds = posts.length ? await all("SELECT post_id, channel_name, status, detail FROM deliveries WHERE post_id = ANY($1) ORDER BY id", [posts.map((p) => p.id)]) : [];
  for (const p of posts) p.deliveries = ds.filter((d) => d.post_id === p.id);
  res.json(posts);
}));

app.post("/api/posts", auth, wrap(async (req, res) => {
  res.json(await createPost(req.user.ws.id, effectivePlan(req.user.ws), req.body, "dashboard"));
}));

app.delete("/api/posts/:id", auth, wrap(async (req, res) => {
  const r = await q("DELETE FROM posts WHERE id=$1 AND workspace_id=$2 AND status='scheduled'", [req.params.id, req.user.ws.id]);
  if (!r.rowCount) fail(400, "Only posts that have not gone out yet can be cancelled.");
  res.json({ ok: true });
}));

// ---------- automations ----------
app.get("/api/automations", auth, wrap(async (req, res) => {
  res.json(await all(
    `SELECT a.*, (SELECT count(*)::int FROM queue_items qi WHERE qi.automation_id=a.id AND qi.used_at IS NULL) AS queued,
            (SELECT json_agg(json_build_object('id', qi.id, 'text', qi.text, 'link', qi.link, 'image_url', qi.image_url) ORDER BY qi.id)
               FROM (SELECT * FROM queue_items WHERE automation_id=a.id AND used_at IS NULL ORDER BY id LIMIT 60) qi) AS items
     FROM automations a WHERE workspace_id=$1 ORDER BY id`, [req.user.ws.id]));
}));

app.post("/api/automations", auth, wrap(async (req, res) => {
  const plan = effectivePlan(req.user.ws);
  const { n } = await one("SELECT count(*)::int AS n FROM automations WHERE workspace_id=$1", [req.user.ws.id]);
  if (n >= PLANS[plan].automations) fail(402, plan === "free" ? "Daily automations start on the Starter plan." : `Your plan allows ${PLANS[plan].automations} automations.`);
  const name = clean(req.body.name, 80) || "Daily post", time = clean(req.body.time, 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, "Choose a time like 09:00.");
  const owned = (await all("SELECT id, type FROM channels WHERE workspace_id=$1", [req.user.ws.id]));
  const ids = (req.body.channels || []).map(Number).filter((id) => owned.some((c) => c.id === id));
  if (!ids.length) fail(400, "Choose at least one channel.");
  const audience = clean(req.body.audience, 100) || null;
  if (owned.filter((c) => ids.includes(c.id)).some((c) => TYPES[c.type].broadcast) && !audience) fail(400, "Choose a contact list for WhatsApp or email.");
  const { date, time: nowT } = nowIST();
  // If today's time has already passed, start tomorrow.
  const last = time <= nowT ? date : null;
  res.json(await one("INSERT INTO automations (workspace_id, name, time_hhmm, channel_ids, audience_list, last_run_date) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [req.user.ws.id, name, time, ids, audience, last]));
}));

app.patch("/api/automations/:id", auth, wrap(async (req, res) => {
  const a = await one("UPDATE automations SET active = coalesce($3, active) WHERE id=$1 AND workspace_id=$2 RETURNING *", [req.params.id, req.user.ws.id, typeof req.body.active === "boolean" ? req.body.active : null]);
  if (!a) fail(404, "Automation not found.");
  res.json(a);
}));

app.delete("/api/automations/:id", auth, wrap(async (req, res) => {
  await q("DELETE FROM automations WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  res.json({ ok: true });
}));

// Body: { items: "one post per line" } or { items: [{text, link, image_url}] }
app.post("/api/automations/:id/items", auth, wrap(async (req, res) => {
  const a = await one("SELECT id FROM automations WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  if (!a) fail(404, "Automation not found.");
  let items = req.body.items;
  if (typeof items === "string") items = items.split(/\r?\n/).map((t) => ({ text: t }));
  items = (items || []).map((i) => ({ text: clean(i.text, 5000), link: clean(i.link, 1000) || null, image_url: clean(i.image_url, 1000) || null, video_url: clean(i.video_url, 1000) || null })).filter((i) => i.text).slice(0, 400);
  if (!items.length) fail(400, "Add at least one post, one per line.");
  for (const i of items) await q("INSERT INTO queue_items (automation_id, text, link, image_url, video_url) VALUES ($1,$2,$3,$4,$5)", [a.id, i.text, i.link, i.image_url, i.video_url]);
  res.json({ ok: true, added: items.length });
}));

// ---------- AI writer: fills an automation's queue from a short brief ----------
app.post("/api/automations/:id/ai", auth, wrap(async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) fail(503, "The AI writer is not switched on yet.");
  const plan = effectivePlan(req.user.ws), cap = PLANS[plan].ai;
  if (!cap) fail(402, "The AI writer is on the Growth and Agency plans.");
  const a = await one("SELECT id FROM automations WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  if (!a) fail(404, "Automation not found.");
  const brief = clean(req.body.brief, 1500), language = clean(req.body.language, 60) || "English";
  const days = Math.min(Math.max(parseInt(req.body.days) || 7, 1), 31);
  if (brief.length < 10) fail(400, "Describe what the posts should be about in a sentence or two.");
  const used = (await one("SELECT posts FROM ai_usage WHERE workspace_id=$1 AND month=to_char(now(),'YYYY-MM')", [req.user.ws.id]))?.posts || 0;
  if (used + days > cap) fail(402, `Your plan includes ${cap} AI posts a month; ${Math.max(cap - used, 0)} left.`);
  rateLimit(`ai:${req.user.ws.id}`, 10, 3600_000);

  const prompt = `Write ${days} social media posts for a business, one for each day, based on this brief:\n\n${brief}\n\nRules:\n- Language: ${language}.\n- Each post stands alone, 1 to 4 short sentences, under 600 characters, friendly and clear.\n- Vary the angle each day. No hashtags unless the brief asks. No made-up facts, prices or dates beyond what the brief says.\n- Reply with only a JSON array of ${days} strings.`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", signal: AbortSignal.timeout(90000),
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.AI_MODEL || "claude-haiku-5-5", max_tokens: 8000, messages: [{ role: "user", content: prompt }] }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("AI writer", data); fail(502, "The AI writer could not respond. Please try again."); }
  const textOut = (data.content || []).map((c) => c.text || "").join("");
  let posts;
  try { posts = JSON.parse(textOut.slice(textOut.indexOf("["), textOut.lastIndexOf("]") + 1)); } catch { fail(502, "The AI writer returned something unexpected. Please try again."); }
  posts = posts.filter((x) => typeof x === "string" && x.trim()).slice(0, days).map((x) => x.trim().slice(0, 2000));
  const link = clean(req.body.link, 1000) || null;
  for (const t of posts) await q("INSERT INTO queue_items (automation_id, text, link) VALUES ($1,$2,$3)", [a.id, t, link]);
  await q(`INSERT INTO ai_usage (workspace_id, month, posts) VALUES ($1, to_char(now(),'YYYY-MM'), $2)
           ON CONFLICT (workspace_id, month) DO UPDATE SET posts = ai_usage.posts + $2`, [req.user.ws.id, posts.length]);
  res.json({ ok: true, added: posts.length });
}));

// ---------- analytics ----------
app.get("/api/analytics", auth, wrap(async (req, res) => {
  const ws = req.user.ws.id;
  const byChannel = await all(
    `SELECT c.type, c.name, count(d.*) FILTER (WHERE d.status='sent')::int AS sent, count(d.*) FILTER (WHERE d.status='failed')::int AS failed
     FROM channels c LEFT JOIN deliveries d ON d.channel_id=c.id AND d.updated_at > now() - interval '30 days'
     WHERE c.workspace_id=$1 GROUP BY c.id ORDER BY sent DESC`, [ws]);
  const clicksByType = await all(
    `SELECT l.channel_type, count(k.*)::int AS clicks FROM links l JOIN clicks k ON k.code=l.code
     WHERE l.workspace_id=$1 AND k.at > now() - interval '30 days' GROUP BY l.channel_type ORDER BY clicks DESC`, [ws]);
  const daily = await all(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day,
       (SELECT count(*)::int FROM clicks k JOIN links l ON l.code=k.code WHERE l.workspace_id=$1 AND k.at >= d AND k.at < d + interval '1 day') AS clicks,
       (SELECT count(*)::int FROM posts p WHERE p.workspace_id=$1 AND p.run_at >= d AND p.run_at < d + interval '1 day' AND p.status IN ('sent','partial')) AS posts
     FROM generate_series(date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '29 days', date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata'), interval '1 day') d`, [ws]);
  const top = await all(
    `SELECT p.id, left(p.text, 140) AS text, p.run_at, sum(l.clicks)::int AS clicks FROM posts p JOIN links l ON l.post_id=p.id
     WHERE p.workspace_id=$1 AND p.run_at > now() - interval '30 days' GROUP BY p.id ORDER BY clicks DESC LIMIT 5`, [ws]);
  const hours = await all(
    `SELECT extract(hour FROM k.at AT TIME ZONE 'Asia/Kolkata')::int AS hour, count(*)::int AS clicks FROM clicks k JOIN links l ON l.code=k.code
     WHERE l.workspace_id=$1 AND k.at > now() - interval '30 days' GROUP BY 1 ORDER BY clicks DESC LIMIT 3`, [ws]);
  res.json({ byChannel, clicksByType, daily, top, bestHours: hours });
}));

app.get("/r/:code", wrap(async (req, res) => {
  const l = await one("SELECT url FROM links WHERE code=$1", [req.params.code]);
  if (!l) return res.status(404).send("This link has expired.");
  // Link previews from apps are not people clicking, so they are not counted.
  if (!/bot|crawler|spider|facebookexternalhit|preview|slurp|whatsapp|telegram|discord|linkedin|pinterest|embedly|skype/i.test(req.get("user-agent") || "")) {
    q("UPDATE links SET clicks = clicks + 1 WHERE code=$1", [req.params.code]).catch(() => {});
    q("INSERT INTO clicks (code) VALUES ($1)", [req.params.code]).catch(() => {});
  }
  res.redirect(302, l.url);
}));

app.delete("/api/queue-items/:id", auth, wrap(async (req, res) => {
  await q("DELETE FROM queue_items qi USING automations a WHERE qi.id=$1 AND qi.automation_id=a.id AND a.workspace_id=$2", [req.params.id, req.user.ws.id]);
  res.json({ ok: true });
}));

// ---------- API keys ----------
app.get("/api/keys", auth, wrap(async (req, res) => {
  res.json(await all("SELECT id, prefix, created_at, last_used_at FROM api_keys WHERE workspace_id=$1 AND revoked_at IS NULL ORDER BY id", [req.user.ws.id]));
}));
app.post("/api/keys", auth, wrap(async (req, res) => {
  if (!PLANS[effectivePlan(req.user.ws)].api) fail(402, "API access is on the Agency / API plan.");
  const key = `sk_live_${randomToken(24)}`;
  await q("INSERT INTO api_keys (workspace_id, prefix, key_hash) VALUES ($1,$2,$3)", [req.user.ws.id, key.slice(0, 14), sha256(key)]);
  res.json({ key });
}));
app.delete("/api/keys/:id", auth, wrap(async (req, res) => {
  await q("UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND workspace_id=$2", [req.params.id, req.user.ws.id]);
  res.json({ ok: true });
}));

// ---------- billing (Razorpay) ----------
app.post("/api/billing/order", auth, wrap(async (req, res) => {
  const { RAZORPAY_KEY_ID: id, RAZORPAY_KEY_SECRET: secret } = process.env;
  if (!id || !secret) fail(503, "Online payment is not switched on yet. Message us on WhatsApp to upgrade.");
  const plan = clean(req.body.plan, 20);
  if (!PLANS[plan] || plan === "free") fail(400, "Choose a paid plan.");
  // Yearly (Dec 2026): 365 days for 10 months' price. Stored as "plan@year" on the payment.
  const yearly = req.body.cycle === "year";
  const amount = PLANS[plan].price * (yearly ? 10 : 1);
  const r = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64") },
    body: JSON.stringify({ amount, currency: "INR", receipt: `ws${req.user.ws.id}-${Date.now()}`, notes: { workspace: String(req.user.ws.id), plan, cycle: yearly ? "year" : "month" } }),
  });
  const order = await r.json();
  if (!r.ok) fail(502, order.error?.description || "Could not start the payment.");
  await q("INSERT INTO payments (workspace_id, plan, order_id, amount) VALUES ($1,$2,$3,$4)", [req.user.ws.id, yearly ? `${plan}@year` : plan, order.id, amount]);
  res.json({ key_id: id, order_id: order.id, amount, plan, cycle: yearly ? "year" : "month", name: req.user.name, email: req.user.email });
}));

app.post("/api/billing/verify", auth, wrap(async (req, res) => {
  const { razorpay_order_id: o, razorpay_payment_id: p, razorpay_signature: s } = req.body;
  const pay = await one("SELECT * FROM payments WHERE order_id=$1 AND workspace_id=$2", [o, req.user.ws.id]);
  if (!pay) fail(404, "Payment not found.");
  const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "").update(`${o}|${p}`).digest("hex");
  if (!s || s.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected))) fail(400, "Payment could not be verified.");
  if (pay.status !== "paid") {
    await q("UPDATE payments SET status='paid', payment_id=$2 WHERE id=$1", [pay.id, p]);
    const [planKey, cycle] = String(pay.plan).split("@");
    await q(`UPDATE workspaces SET plan=$2, plan_until = greatest(coalesce(plan_until, now()), now()) + make_interval(days => $3) WHERE id=$1`, [req.user.ws.id, planKey, cycle === "year" ? 365 : 30]);
  }
  res.json({ ok: true });
}));

// ---------- admin (separate username and password) ----------
// First run: no admin exists, so a one-time setup code is printed in the server logs.
let setupCodeHash = null;
async function prepareAdminSetup() {
  const { n } = await one("SELECT count(*)::int AS n FROM admins");
  if (n) { setupCodeHash = null; return; }
  const code = randomToken(4).toUpperCase();
  setupCodeHash = sha256(code);
  console.log(`ADMIN SETUP CODE: ${code}  (open /admin to create the admin login; a new code is made on each restart until then)`);
}

async function loadAdmin(req) {
  const t = cookies(req).asid;
  if (!t) return null;
  return one("SELECT a.id, a.username FROM admin_sessions s JOIN admins a ON a.id=s.admin_id WHERE s.token_hash=$1 AND s.expires_at > now()", [sha256(t)]);
}
const adminAuth = wrap(async (req, res, next) => {
  req.admin = await loadAdmin(req);
  if (!req.admin) fail(401, "Please log in as admin.");
  next();
});
async function startAdminSession(res, adminId) {
  const token = randomToken();
  await q("INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES ($1,$2, now() + interval '12 hours')", [sha256(token), adminId]);
  res.append("Set-Cookie", `asid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${PROD ? "; Secure" : ""}`);
}

app.get("/api/admin/state", wrap(async (req, res) => {
  const admin = await loadAdmin(req);
  res.json({ needsSetup: !!setupCodeHash, admin: admin ? { username: admin.username } : null });
}));

app.post("/api/admin/setup", wrap(async (req, res) => {
  rateLimit(`asetup:${req.ip}`, 10, 3600_000);
  if (!setupCodeHash) fail(400, "Admin is already set up. Log in instead.");
  const code = clean(req.body.code, 40).toUpperCase(), username = clean(req.body.username, 60).toLowerCase(), password = String(req.body.password || "");
  if (sha256(code) !== setupCodeHash) fail(401, "That setup code is wrong. Find the current one in the Railway logs.");
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) fail(400, "Username: 3 or more letters, numbers, dots or dashes.");
  if (password.length < 10) fail(400, "Use a password of at least 10 characters.");
  const a = await one("INSERT INTO admins (username, password_hash) VALUES ($1,$2) RETURNING id", [username, await bcrypt.hash(password, 12)]);
  setupCodeHash = null;
  await startAdminSession(res, a.id);
  res.json({ ok: true });
}));

app.post("/api/admin/login", wrap(async (req, res) => {
  rateLimit(`alogin:${req.ip}`, 10, 900_000);
  const a = await one("SELECT * FROM admins WHERE username=$1", [clean(req.body.username, 60).toLowerCase()]);
  if (!a || !(await bcrypt.compare(String(req.body.password || ""), a.password_hash))) fail(401, "Username or password is wrong.");
  await startAdminSession(res, a.id);
  res.json({ ok: true });
}));

app.post("/api/admin/logout", wrap(async (req, res) => {
  const t = cookies(req).asid;
  if (t) await q("DELETE FROM admin_sessions WHERE token_hash=$1", [sha256(t)]);
  res.append("Set-Cookie", `asid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${PROD ? "; Secure" : ""}`);
  res.json({ ok: true });
}));

app.post("/api/admin/password", adminAuth, wrap(async (req, res) => {
  const a = await one("SELECT * FROM admins WHERE id=$1", [req.admin.id]);
  if (!(await bcrypt.compare(String(req.body.current || ""), a.password_hash))) fail(401, "Current password is wrong.");
  const next = String(req.body.password || "");
  if (next.length < 10) fail(400, "Use a password of at least 10 characters.");
  await q("UPDATE admins SET password_hash=$2 WHERE id=$1", [a.id, await bcrypt.hash(next, 12)]);
  await q("DELETE FROM admin_sessions WHERE admin_id=$1", [a.id]);
  await startAdminSession(res, a.id);
  res.json({ ok: true });
}));

app.get("/api/admin/overview", adminAuth, wrap(async (req, res) => {
  const stats = await one(`SELECT
    (SELECT count(*)::int FROM users) AS users,
    (SELECT count(*)::int FROM users WHERE created_at > now() - interval '7 days') AS users_7d,
    (SELECT count(*)::int FROM workspaces WHERE plan <> 'free' AND plan_until > now()) AS paying,
    (SELECT count(*)::int FROM posts WHERE run_at > now() - interval '1 day' AND status IN ('sent','partial')) AS posts_24h,
    (SELECT count(*)::int FROM posts WHERE run_at > now() - interval '30 days' AND status IN ('sent','partial')) AS posts_30d,
    (SELECT count(*)::int FROM deliveries WHERE status='failed' AND updated_at > now() - interval '1 day') AS failed_24h,
    (SELECT count(*)::int FROM posts WHERE status='scheduled') AS scheduled,
    (SELECT coalesce(sum(amount),0)::int FROM payments WHERE status='paid' AND created_at > now() - interval '30 days') AS revenue_30d,
    (SELECT count(*)::int FROM channels) AS channels,
    (SELECT count(*)::int FROM waitlist) AS waitlist`);
  const planMix = await all("SELECT CASE WHEN plan <> 'free' AND plan_until > now() THEN plan ELSE 'free' END AS plan, count(*)::int AS n FROM workspaces GROUP BY 1");
  stats.mrr = planMix.reduce((s, r) => s + (PLANS[r.plan]?.price || 0) * r.n, 0);
  res.json({
    stats, planMix,
    channelMix: await all("SELECT type, count(*)::int AS n FROM channels GROUP BY type ORDER BY n DESC"),
    users: await all(`SELECT u.email, u.name, u.created_at, w.id AS ws_id, w.name AS business, w.plan, w.plan_until,
                       (SELECT count(*)::int FROM channels c WHERE c.workspace_id=w.id) AS channels,
                       (SELECT count(*)::int FROM posts p WHERE p.workspace_id=w.id) AS posts,
                       (SELECT max(run_at) FROM posts p WHERE p.workspace_id=w.id) AS last_post
                      FROM users u JOIN workspaces w ON w.owner_id=u.id ORDER BY u.id DESC LIMIT 1000`),
    payments: await all(`SELECT p.created_at, p.plan, p.amount, p.status, p.payment_id, u.email FROM payments p
                         JOIN workspaces w ON w.id=p.workspace_id JOIN users u ON u.id=w.owner_id ORDER BY p.id DESC LIMIT 200`),
    failures: await all(`SELECT d.updated_at, d.channel_name, d.detail, u.email FROM deliveries d JOIN posts p ON p.id=d.post_id
                         JOIN workspaces w ON w.id=p.workspace_id JOIN users u ON u.id=w.owner_id
                         WHERE d.status='failed' ORDER BY d.id DESC LIMIT 100`),
    waitlist: await all("SELECT name, phone, email, business, created_at FROM waitlist ORDER BY id DESC LIMIT 1000"),
  });
}));

app.post("/api/admin/plan", adminAuth, wrap(async (req, res) => {
  const plan = clean(req.body.plan, 20), days = Math.min(Math.max(Number(req.body.days) || 30, 1), 3650);
  if (!PLANS[plan]) fail(400, "Unknown plan.");
  await q("UPDATE workspaces SET plan=$2, plan_until = CASE WHEN $2='free' THEN NULL ELSE now() + make_interval(days => $3) END WHERE id=$1", [req.body.ws_id, plan, days]);
  res.json({ ok: true });
}));

// ---------- waitlist (from the website) ----------
app.post("/api/waitlist", wrap(async (req, res) => {
  rateLimit(`wl:${req.ip}`, 10, 3600_000);
  const b = req.body || {};
  if (clean(b.website, 100)) return res.json({ ok: true });
  const name = clean(b.name, 100), phone = clean(b.phone, 30), email = clean(b.email, 150), business = clean(b.business, 60);
  if (!name || phone.replace(/\D/g, "").length < 10) fail(400, "Please add your name and a valid WhatsApp number.");
  await q("INSERT INTO waitlist (name, phone, email, business, source) VALUES ($1,$2,$3,$4,$5)", [name, phone, email || null, business || null, clean(req.get("referer"), 200) || null]);
  res.json({ ok: true });
}));

// ---------- public API v1 ----------
const apiAuth = wrap(async (req, res, next) => {
  const key = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const row = key && await one(
    `SELECT k.id AS key_id, w.* FROM api_keys k JOIN workspaces w ON w.id=k.workspace_id WHERE k.key_hash=$1 AND k.revoked_at IS NULL`, [sha256(key)]);
  if (!row) fail(401, "Missing or invalid API key. Send it as: Authorization: Bearer sk_live_...");
  rateLimit(`api:${row.key_id}`, 120, 60_000);
  q("UPDATE api_keys SET last_used_at=now() WHERE id=$1", [row.key_id]).catch(() => {});
  req.ws = row;
  next();
});

app.get("/v1/channels", apiAuth, wrap(async (req, res) => {
  res.json({ data: await all("SELECT id, type, name FROM channels WHERE workspace_id=$1 ORDER BY id", [req.ws.id]) });
}));
app.post("/v1/posts", apiAuth, wrap(async (req, res) => {
  const p = await createPost(req.ws.id, effectivePlan(req.ws), req.body, "api");
  res.status(202).json({ id: p.id, status: p.status, run_at: p.run_at, channel_ids: p.channel_ids });
}));
app.get("/v1/posts/:id", apiAuth, wrap(async (req, res) => {
  const p = await postWithDeliveries(req.ws.id, req.params.id);
  if (!p) fail(404, "Post not found.");
  res.json(p);
}));
app.delete("/v1/posts/:id", apiAuth, wrap(async (req, res) => {
  const r = await q("DELETE FROM posts WHERE id=$1 AND workspace_id=$2 AND status='scheduled'", [req.params.id, req.ws.id]);
  if (!r.rowCount) fail(400, "Only scheduled posts can be cancelled.");
  res.json({ ok: true });
}));

// ---------- pages ----------
app.get("/health", wrap(async (req, res) => { await q("SELECT 1"); res.json({ ok: true }); }));
app.get(["/app", "/app/"], (req, res) => res.sendFile(path.join(PUBLIC, "app.html")));
app.get(["/demo", "/demo/"], (req, res) => res.sendFile(path.join(PUBLIC, "demo.html")));
app.get(["/admin", "/admin/"], (req, res) => res.sendFile(path.join(PUBLIC, "admin.html")));
app.use(express.static(PUBLIC, { maxAge: "5m", extensions: ["html"] }));

app.use((err, req, res, next) => {
  if (!(err instanceof HttpError)) console.error(err);
  const status = err instanceof HttpError ? err.status : err.type === "entity.parse.failed" ? 400 : 500;
  const msg = err instanceof HttpError ? err.message : status === 400 ? "Invalid JSON." : "Something went wrong. Please try again.";
  if (req.path.startsWith("/api/") || req.path.startsWith("/v1/")) res.status(status).json({ error: msg });
  else res.status(status).send(msg);
});

await migrate();
await initCrypto();
await prepareAdminSetup();
startScheduler();
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Senda running on :${port}`));
