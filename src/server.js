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
const ADMINS = (process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);

export const PLANS = {
  free: { label: "Free", price: 0, channels: 3, postsPerMonth: 30, automations: 0, api: false },
  starter: { label: "Starter", price: 49900, channels: 50, postsPerMonth: Infinity, automations: 2, api: false },
  growth: { label: "Growth", price: 149900, channels: 100, postsPerMonth: Infinity, automations: 50, api: false },
  agency: { label: "Agency / API", price: 499900, channels: 500, postsPerMonth: Infinity, automations: 500, api: true },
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
  return { id: row.id, email: row.email, name: row.name, admin: ADMINS.includes(row.email), ws: { id: row.ws_id, name: row.ws_name, plan: row.plan, plan_until: row.plan_until } };
}
const auth = wrap(async (req, res, next) => {
  req.user = await loadUser(req);
  if (!req.user) fail(401, "Please log in.");
  next();
});
const adminOnly = (req, res, next) => (req.user?.admin ? next() : next(new HttpError(403, "Admins only.")));

// ---------- core actions shared by the dashboard and the API ----------
async function createPost(wsId, plan, body, source) {
  const text = clean(body.text, 5000);
  const link = clean(body.link, 1000) || null;
  const image_url = clean(body.image_url, 1000) || null;
  if (!text) fail(400, "Write something to post.");
  if (!isUrl(link) || !isUrl(image_url)) fail(400, "Links and image URLs must start with http:// or https://");

  const owned = await all("SELECT id, type, name FROM channels WHERE workspace_id=$1", [wsId]);
  const wanted = Array.isArray(body.channels) ? body.channels : [];
  const ids = [...new Set(wanted.flatMap((w) => owned.filter((c) => String(c.id) === String(w) || c.type === w || c.name === w).map((c) => c.id)))];
  if (!ids.length) fail(400, "Choose at least one connected channel.");
  const chosen = owned.filter((c) => ids.includes(c.id));
  if (!image_url && chosen.some((c) => TYPES[c.type].needsImage)) fail(400, "Instagram needs an image URL.");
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
    `INSERT INTO posts (workspace_id, text, link, image_url, channel_ids, audience_list, status, run_at, source)
     VALUES ($1,$2,$3,$4,$5,$6,'scheduled',$7,$8) RETURNING *`,
    [wsId, text, link, image_url, ids, audience, runAt, source]);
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
    user: { email: req.user.email, name: req.user.name, admin: req.user.admin },
    workspace: { name: req.user.ws.name, plan, plan_until: req.user.ws.plan_until },
    limits: { ...PLANS[plan], postsPerMonth: PLANS[plan].postsPerMonth === Infinity ? null : PLANS[plan].postsPerMonth },
    usage, plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { label: v.label, price: v.price }])),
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
  for (const [key, label] of t.fields) {
    config[key] = clean(req.body.config?.[key], 2000);
    if (!config[key] && !/language/.test(key)) fail(400, `${label} is required.`);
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
  items = (items || []).map((i) => ({ text: clean(i.text, 5000), link: clean(i.link, 1000) || null, image_url: clean(i.image_url, 1000) || null })).filter((i) => i.text).slice(0, 400);
  if (!items.length) fail(400, "Add at least one post, one per line.");
  for (const i of items) await q("INSERT INTO queue_items (automation_id, text, link, image_url) VALUES ($1,$2,$3,$4)", [a.id, i.text, i.link, i.image_url]);
  res.json({ ok: true, added: items.length });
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
  if (!PLANS[effectivePlan(req.user.ws)].api && !req.user.admin) fail(402, "API access is on the Agency / API plan.");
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
  const amount = PLANS[plan].price;
  const r = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64") },
    body: JSON.stringify({ amount, currency: "INR", receipt: `ws${req.user.ws.id}-${Date.now()}`, notes: { workspace: String(req.user.ws.id), plan } }),
  });
  const order = await r.json();
  if (!r.ok) fail(502, order.error?.description || "Could not start the payment.");
  await q("INSERT INTO payments (workspace_id, plan, order_id, amount) VALUES ($1,$2,$3,$4)", [req.user.ws.id, plan, order.id, amount]);
  res.json({ key_id: id, order_id: order.id, amount, plan, name: req.user.name, email: req.user.email });
}));

app.post("/api/billing/verify", auth, wrap(async (req, res) => {
  const { razorpay_order_id: o, razorpay_payment_id: p, razorpay_signature: s } = req.body;
  const pay = await one("SELECT * FROM payments WHERE order_id=$1 AND workspace_id=$2", [o, req.user.ws.id]);
  if (!pay) fail(404, "Payment not found.");
  const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "").update(`${o}|${p}`).digest("hex");
  if (!s || s.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected))) fail(400, "Payment could not be verified.");
  if (pay.status !== "paid") {
    await q("UPDATE payments SET status='paid', payment_id=$2 WHERE id=$1", [pay.id, p]);
    await q(`UPDATE workspaces SET plan=$2, plan_until = greatest(coalesce(plan_until, now()), now()) + interval '30 days' WHERE id=$1`, [req.user.ws.id, pay.plan]);
  }
  res.json({ ok: true });
}));

// ---------- admin ----------
app.get("/api/admin", auth, adminOnly, wrap(async (req, res) => {
  res.json({
    waitlist: await all("SELECT name, phone, email, business, created_at FROM waitlist ORDER BY id DESC LIMIT 500"),
    users: await all(`SELECT u.email, u.name, u.created_at, w.id AS ws_id, w.name AS business, w.plan, w.plan_until,
                       (SELECT count(*)::int FROM posts p WHERE p.workspace_id=w.id) AS posts
                      FROM users u JOIN workspaces w ON w.owner_id=u.id ORDER BY u.id DESC LIMIT 500`),
  });
}));
app.post("/api/admin/plan", auth, adminOnly, wrap(async (req, res) => {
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
startScheduler();
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Senda running on :${port}`));
