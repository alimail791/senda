import crypto from "node:crypto";
import nodemailer from "nodemailer";

// Each channel type: the fields a user fills in ([key, label, secret, optional]),
// whether it broadcasts to a contact list, what media it needs, and how to send and test.
const GRAPH = "https://graph.facebook.com/v21.0";
const THREADS = "https://graph.threads.net/v1.0";
const LINKEDIN_VERSION = process.env.LINKEDIN_VERSION || "202610";

const fullText = (p) => (p.link ? `${p.text}\n\n${p.link}` : p.text);
const firstLine = (s, n) => s.split("\n")[0].slice(0, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 20000) });
  const body = await res.text();
  let json;
  try { json = body ? JSON.parse(body) : {}; } catch { json = { raw: body.slice(0, 300) }; }
  if (!res.ok || json.ok === false || json.error?.message) {
    const e = json.error;
    const msg = json.description || e?.message || (typeof e === "string" ? e : "") || json.message || json.detail || json.title || json.raw || `HTTP ${res.status}`;
    throw new Error(String(msg).slice(0, 300));
  }
  return { json, res };
}
const postJSON = async (url, data, headers = {}) =>
  (await call(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) })).json;
const getJSON = async (url, headers = {}) => (await call(url, { headers })).json;
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();

// ---- OAuth 1.0a for X ----
const pct = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
export function oauth1Header(method, url, c, extraParams = {}, nonce = crypto.randomBytes(16).toString("hex"), ts = Math.floor(Date.now() / 1000)) {
  const oauth = {
    oauth_consumer_key: c.api_key, oauth_nonce: nonce, oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(ts), oauth_token: c.access_token, oauth_version: "1.0",
  };
  const u = new URL(url);
  const params = { ...Object.fromEntries(u.searchParams), ...extraParams, ...oauth };
  const paramStr = Object.keys(params).sort().map((k) => `${pct(k)}=${pct(params[k])}`).join("&");
  const base = [method.toUpperCase(), pct(`${u.origin}${u.pathname}`), pct(paramStr)].join("&");
  const key = `${pct(c.api_secret)}&${pct(c.access_secret)}`;
  oauth.oauth_signature = crypto.createHmac("sha1", key).update(base).digest("base64");
  return "OAuth " + Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(", ");
}

// ---- Google (YouTube, Business Profile) ----
async function googleToken(c) {
  const { json } = await call("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: "refresh_token" }),
  });
  if (!json.access_token) throw new Error("Google did not return an access token");
  return json.access_token;
}
const GOOGLE_FIELDS = [["client_id", "Google OAuth client ID", false], ["client_secret", "Google OAuth client secret", true], ["refresh_token", "Refresh token", true]];

async function download(url, maxMB) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Could not download the video (HTTP ${res.status})`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len > maxMB * 1048576) throw new Error(`Video is larger than ${maxMB} MB`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxMB * 1048576) throw new Error(`Video is larger than ${maxMB} MB`);
  return { buf, type: res.headers.get("content-type") || "video/mp4" };
}

// ---- SMS helpers ----
const smsText = (p) => fullText(p).replace(/\s*\n\s*/g, " ").slice(0, 300);
const digits = (ph) => ph.replace(/\D/g, "");

export const TYPES = {
  facebook: {
    label: "Facebook Page",
    help: "Paste your Page ID and a Page access token with pages_manage_posts permission (from Meta Business Suite or the Graph API Explorer).",
    fields: [["page_id", "Page ID", false], ["page_token", "Page access token", true]],
    async send(c, p) {
      if (p.image_url) await postJSON(`${GRAPH}/${c.page_id}/photos`, { url: p.image_url, caption: fullText(p), access_token: c.page_token });
      else await postJSON(`${GRAPH}/${c.page_id}/feed`, { message: p.text, link: p.link || undefined, access_token: c.page_token });
      return "posted";
    },
    async test(c) { const r = await getJSON(`${GRAPH}/${c.page_id}?fields=name&access_token=${encodeURIComponent(c.page_token)}`); return `connected to ${r.name}`; },
  },
  instagram: {
    label: "Instagram (business account)",
    help: "Needs an Instagram business account linked to a Facebook Page. Paste the Instagram user ID and an access token with instagram_content_publish. Every Instagram post needs an image URL.",
    fields: [["ig_user_id", "Instagram user ID", false], ["token", "Access token", true]],
    needs: "image",
    async send(c, p) {
      const m = await postJSON(`${GRAPH}/${c.ig_user_id}/media`, { image_url: p.image_url, caption: fullText(p).slice(0, 2200), access_token: c.token });
      await sleep(4000);
      await postJSON(`${GRAPH}/${c.ig_user_id}/media_publish`, { creation_id: m.id, access_token: c.token });
      return "posted";
    },
    async test(c) { const r = await getJSON(`${GRAPH}/${c.ig_user_id}?fields=username&access_token=${encodeURIComponent(c.token)}`); return `connected to @${r.username}`; },
  },
  threads: {
    label: "Threads",
    help: "From the Threads API (Meta developer app with threads_content_publish): paste your Threads user ID and a long-lived access token.",
    fields: [["user_id", "Threads user ID", false], ["token", "Access token", true]],
    async send(c, p) {
      const m = await postJSON(`${THREADS}/${c.user_id}/threads`, { media_type: p.image_url ? "IMAGE" : "TEXT", text: fullText(p).slice(0, 500), image_url: p.image_url || undefined, access_token: c.token });
      await sleep(4000);
      await postJSON(`${THREADS}/${c.user_id}/threads_publish`, { creation_id: m.id, access_token: c.token });
      return "posted";
    },
    async test(c) { const r = await getJSON(`${THREADS}/me?fields=username&access_token=${encodeURIComponent(c.token)}`); return `connected to @${r.username}`; },
  },
  x: {
    label: "X (Twitter)",
    help: "From developer.x.com: create an app with Read and Write permission, then paste the API key, API secret, access token and access token secret. Posts are cut to fit 280 characters.",
    fields: [["api_key", "API key", false], ["api_secret", "API secret", true], ["access_token", "Access token", false], ["access_secret", "Access token secret", true]],
    async send(c, p) {
      const room = 280 - (p.link ? 25 : 0);
      const text = (p.text.length > room ? p.text.slice(0, room - 1) + "…" : p.text) + (p.link ? `\n\n${p.link}` : "");
      const url = "https://api.x.com/2/tweets";
      const r = await postJSON(url, { text }, { Authorization: oauth1Header("POST", url, c) });
      return `posted (id ${r.data?.id || "?"})`;
    },
    async test(c) { const url = "https://api.x.com/2/users/me"; const r = await getJSON(url, { Authorization: oauth1Header("GET", url, c) }); return `connected to @${r.data?.username}`; },
  },
  linkedin: {
    label: "LinkedIn (profile or company page)",
    help: "Paste an access token with w_member_social (profile) or w_organization_social (company page), and the author: urn:li:person:ID or urn:li:organization:ID.",
    fields: [["token", "Access token", true], ["author", "Author URN (urn:li:person:... or urn:li:organization:...)", false]],
    async send(c, p) {
      const body = {
        author: c.author, commentary: p.text.slice(0, 3000), visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
      };
      if (p.link) body.content = { article: { source: p.link, title: firstLine(p.text, 200) } };
      await postJSON("https://api.linkedin.com/rest/posts", body, { Authorization: `Bearer ${c.token}`, "LinkedIn-Version": LINKEDIN_VERSION, "X-Restli-Protocol-Version": "2.0.0" });
      return "posted";
    },
    async test(c) {
      if (!/^urn:li:(person|organization):\S+$/.test(c.author)) throw new Error("Author must look like urn:li:person:ID or urn:li:organization:ID");
      return "saved";
    },
  },
  pinterest: {
    label: "Pinterest board",
    help: "Paste a Pinterest access token with pins:write and the board ID. Every pin needs an image URL.",
    fields: [["token", "Access token", true], ["board_id", "Board ID", false]],
    needs: "image",
    async send(c, p) {
      await postJSON("https://api.pinterest.com/v5/pins", { board_id: c.board_id, title: firstLine(p.text, 100), description: p.text.slice(0, 800), link: p.link || undefined, media_source: { source_type: "image_url", url: p.image_url } }, { Authorization: `Bearer ${c.token}` });
      return "pinned";
    },
    async test(c) { const r = await getJSON("https://api.pinterest.com/v5/user_account", { Authorization: `Bearer ${c.token}` }); return `connected to ${r.username}`; },
  },
  youtube: {
    label: "YouTube (videos and Shorts)",
    help: "Needs a Google Cloud OAuth client with the YouTube Data API on, and a refresh token with the youtube.upload scope. Each post needs a video URL (MP4). Vertical videos under 60 seconds become Shorts.",
    fields: [...GOOGLE_FIELDS, ["privacy", "Privacy: public, unlisted or private", false, true], ["shorts", "Add #Shorts to titles? yes or no", false, true]],
    needs: "video",
    async send(c, p) {
      const token = await googleToken(c);
      const { buf, type } = await download(p.video_url, 256);
      let title = firstLine(p.text, 95);
      if (/^y/i.test(c.shorts || "") && !/#shorts/i.test(title)) title = `${title.slice(0, 90)} #Shorts`;
      const meta = { snippet: { title, description: fullText(p).slice(0, 4900), categoryId: "22" }, status: { privacyStatus: ["public", "unlisted", "private"].includes(c.privacy) ? c.privacy : "public", selfDeclaredMadeForKids: false } };
      const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": type, "X-Upload-Content-Length": String(buf.length) }, body: JSON.stringify(meta), signal: AbortSignal.timeout(30000),
      });
      if (!init.ok) throw new Error(`YouTube: ${(await init.text()).slice(0, 250)}`);
      const { json } = await call(init.headers.get("location"), { method: "PUT", headers: { "Content-Type": type, "Content-Length": String(buf.length) }, body: buf, timeout: 600000 });
      return `uploaded https://youtu.be/${json.id}`;
    },
    async test(c) { const t = await googleToken(c); const r = await getJSON("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { Authorization: `Bearer ${t}` }); return `connected to ${r.items?.[0]?.snippet?.title || "your channel"}`; },
  },
  gbp: {
    label: "Google Business Profile",
    help: "Needs a Google OAuth client with the Business Profile API approved and a refresh token with the business.manage scope, plus your account ID and location ID.",
    fields: [...GOOGLE_FIELDS, ["account_id", "Account ID (numbers only)", false], ["location_id", "Location ID (numbers only)", false]],
    async send(c, p) {
      const token = await googleToken(c);
      const body = { languageCode: "en-IN", summary: p.text.slice(0, 1500), topicType: "STANDARD" };
      if (p.link) body.callToAction = { actionType: "LEARN_MORE", url: p.link };
      if (p.image_url) body.media = [{ mediaFormat: "PHOTO", sourceUrl: p.image_url }];
      await postJSON(`https://mybusiness.googleapis.com/v4/accounts/${c.account_id}/locations/${c.location_id}/localPosts`, body, { Authorization: `Bearer ${token}` });
      return "posted";
    },
    async test(c) { await googleToken(c); return "Google login works"; },
  },
  telegram: {
    label: "Telegram channel or group",
    help: "Create a bot with @BotFather, add it as an admin of your channel, then paste the bot token and the channel username (like @mychannel) or chat ID.",
    fields: [["bot_token", "Bot token", true], ["chat_id", "Channel username or chat ID", false]],
    async send(c, p) {
      const base = `https://api.telegram.org/bot${c.bot_token}`;
      if (p.video_url) await postJSON(`${base}/sendVideo`, { chat_id: c.chat_id, video: p.video_url, caption: fullText(p).slice(0, 1024) });
      else if (p.image_url) await postJSON(`${base}/sendPhoto`, { chat_id: c.chat_id, photo: p.image_url, caption: fullText(p).slice(0, 1024) });
      else await postJSON(`${base}/sendMessage`, { chat_id: c.chat_id, text: fullText(p).slice(0, 4096) });
      return "posted";
    },
    async test(c) { const r = await getJSON(`https://api.telegram.org/bot${c.bot_token}/getMe`); return `bot @${r.result.username} works`; },
  },
  discord: {
    label: "Discord channel",
    help: "In Discord: channel settings, Integrations, Webhooks, New webhook, Copy URL.",
    fields: [["webhook_url", "Webhook URL", true]],
    async send(c, p) {
      await call(c.webhook_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: [fullText(p), p.video_url].filter(Boolean).join("\n").slice(0, 2000), embeds: p.image_url ? [{ image: { url: p.image_url } }] : undefined }) });
      return "posted";
    },
    async test(c) { const r = await getJSON(c.webhook_url); return `webhook for #${r.name || "channel"} works`; },
  },
  whatsapp: {
    label: "WhatsApp broadcast (Cloud API)",
    help: "Uses the WhatsApp Business Cloud API. Paste the phone number ID, a permanent access token and an approved template name whose body has one variable {{1}}. The post text goes into {{1}} and is sent to every number in the chosen contact list.",
    fields: [["phone_number_id", "Phone number ID", false], ["token", "Access token", true], ["template", "Approved template name", false], ["language", "Template language code (default en)", false, true]],
    broadcast: "phone",
    async send(c, p, contacts) {
      let ok = 0, last = "";
      for (const ct of contacts) {
        try {
          await postJSON(`${GRAPH}/${c.phone_number_id}/messages`, {
            messaging_product: "whatsapp", to: digits(ct.phone), type: "template",
            template: { name: c.template, language: { code: c.language || "en" }, components: [{ type: "body", parameters: [{ type: "text", text: fullText(p).replace(/\s*\n\s*/g, " ").slice(0, 1000) }] }] },
          }, { Authorization: `Bearer ${c.token}` });
          ok++;
        } catch (e) { last = e.message; }
        await sleep(80);
      }
      return result(ok, contacts.length, last);
    },
    async test(c) { const r = await getJSON(`${GRAPH}/${c.phone_number_id}?fields=display_phone_number&access_token=${encodeURIComponent(c.token)}`); return `connected to ${r.display_phone_number}`; },
  },
  sms_msg91: {
    label: "SMS (MSG91, India DLT)",
    help: "India needs DLT registration. In MSG91, create a Flow/SMS template approved on DLT with one variable ##var1##, then paste your auth key and the template ID. The post text goes into var1.",
    fields: [["authkey", "MSG91 auth key", true], ["template_id", "Template ID", false]],
    broadcast: "phone",
    async send(c, p, contacts) {
      let ok = 0, last = "";
      for (let i = 0; i < contacts.length; i += 100) {
        const batch = contacts.slice(i, i + 100);
        try {
          const r = await postJSON("https://control.msg91.com/api/v5/flow", { template_id: c.template_id, short_url: "0", recipients: batch.map((ct) => ({ mobiles: digits(ct.phone), var1: smsText(p) })) }, { authkey: c.authkey, accept: "application/json" });
          if (r.type === "error") throw new Error(r.message || "MSG91 error");
          ok += batch.length;
        } catch (e) { last = e.message; }
      }
      return result(ok, contacts.length, last);
    },
    async test() { return "saved"; },
  },
  sms_twilio: {
    label: "SMS (Twilio)",
    help: "Paste your Twilio account SID, auth token and sending number. For Indian numbers Twilio also needs DLT registration.",
    fields: [["account_sid", "Account SID", false], ["auth_token", "Auth token", true], ["from", "From number (+1...) or sender ID", false]],
    broadcast: "phone",
    async send(c, p, contacts) {
      const auth = "Basic " + Buffer.from(`${c.account_sid}:${c.auth_token}`).toString("base64");
      let ok = 0, last = "";
      for (const ct of contacts) {
        try {
          await call(`https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}/Messages.json`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" }, body: form({ To: ct.phone.startsWith("+") ? ct.phone : `+${digits(ct.phone)}`, From: c.from, Body: smsText(p) }) });
          ok++;
        } catch (e) { last = e.message; }
      }
      return result(ok, contacts.length, last);
    },
    async test(c) { const r = await getJSON(`https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}.json`, { Authorization: "Basic " + Buffer.from(`${c.account_sid}:${c.auth_token}`).toString("base64") }); return `connected to ${r.friendly_name}`; },
  },
  email: {
    label: "Email broadcast (SMTP)",
    help: "Any SMTP provider works (Zoho, Gmail with an app password, Brevo, Amazon SES). The post is emailed to every address in the chosen contact list.",
    fields: [["host", "SMTP host", false], ["port", "SMTP port (587 or 465)", false], ["user", "SMTP username", false], ["pass", "SMTP password", true], ["from", "From address (Name <you@domain.com>)", false]],
    broadcast: "email",
    async send(c, p, contacts) {
      const t = mailer(c);
      const esc = (s) => s.replace(/[&<>"]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[x]));
      const html = `<div style="font-family:sans-serif;font-size:16px;line-height:1.5">${p.image_url ? `<img src="${esc(p.image_url)}" style="max-width:100%"><br>` : ""}${esc(p.text).replace(/\n/g, "<br>")}${p.link ? `<p><a href="${esc(p.link)}">${esc(p.link)}</a></p>` : ""}${p.video_url ? `<p><a href="${esc(p.video_url)}">Watch the video</a></p>` : ""}</div>`;
      let ok = 0, last = "";
      for (const ct of contacts) {
        try { await t.sendMail({ from: c.from, to: ct.email, subject: firstLine(p.text, 80), text: fullText(p), html }); ok++; } catch (e) { last = e.message; }
      }
      return result(ok, contacts.length, last);
    },
    async test(c) { await mailer(c).verify(); return "SMTP login works"; },
  },
  webhook: {
    label: "Webhook (your own app, Zapier, Make)",
    help: "Senda sends each post as JSON to this URL. Use it to reach any other app.",
    fields: [["url", "Webhook URL", false]],
    async send(c, p) {
      await call(c.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "post.published", id: p.id, text: p.text, link: p.link, image_url: p.image_url, video_url: p.video_url }) });
      return "delivered";
    },
    async test() { return "saved"; },
  },
};

function result(ok, total, last) {
  if (!ok) throw new Error(`0 of ${total} sent. ${last}`);
  return `sent to ${ok} of ${total}${last ? `. Last error: ${last}` : ""}`;
}

function mailer(c) {
  const port = Number(c.port || 587);
  return nodemailer.createTransport({ host: c.host, port, secure: port === 465, auth: { user: c.user, pass: c.pass } });
}

export const publicTypes = () =>
  Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, { label: t.label, help: t.help, fields: t.fields.map(([key, label, secret, optional]) => ({ key, label, secret: !!secret, optional: !!optional })), broadcast: t.broadcast || null, needs: t.needs || null }]));
