import nodemailer from "nodemailer";

// Each channel type: the fields a user fills in, whether it broadcasts to a contact list, and how to send.
const GRAPH = "https://graph.facebook.com/v21.0";

const fullText = (p) => (p.link ? `${p.text}\n\n${p.link}` : p.text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
  const body = await res.text();
  let json;
  try { json = JSON.parse(body); } catch { json = { raw: body.slice(0, 300) }; }
  if (!res.ok || json.ok === false || json.error) {
    const msg = json.description || json.error?.message || json.message || json.raw || `HTTP ${res.status}`;
    throw new Error(String(msg).slice(0, 300));
  }
  return json;
}
const postJSON = (url, data, headers = {}) =>
  call(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) });

export const TYPES = {
  telegram: {
    label: "Telegram channel or group",
    help: "Create a bot with @BotFather, add it as an admin of your channel, then paste the bot token and the channel username (like @mychannel) or chat ID.",
    fields: [["bot_token", "Bot token", true], ["chat_id", "Channel username or chat ID", false]],
    async send(c, p) {
      const base = `https://api.telegram.org/bot${c.bot_token}`;
      if (p.image_url) await postJSON(`${base}/sendPhoto`, { chat_id: c.chat_id, photo: p.image_url, caption: fullText(p).slice(0, 1024) });
      else await postJSON(`${base}/sendMessage`, { chat_id: c.chat_id, text: fullText(p).slice(0, 4096) });
      return "posted";
    },
    async test(c) { const r = await call(`https://api.telegram.org/bot${c.bot_token}/getMe`); return `bot @${r.result.username} works`; },
  },
  facebook: {
    label: "Facebook Page",
    help: "Paste your Page ID and a Page access token with pages_manage_posts permission (from Meta Business Suite or the Graph API Explorer).",
    fields: [["page_id", "Page ID", false], ["page_token", "Page access token", true]],
    async send(c, p) {
      if (p.image_url) await postJSON(`${GRAPH}/${c.page_id}/photos`, { url: p.image_url, caption: fullText(p), access_token: c.page_token });
      else await postJSON(`${GRAPH}/${c.page_id}/feed`, { message: p.text, link: p.link || undefined, access_token: c.page_token });
      return "posted";
    },
    async test(c) { const r = await call(`${GRAPH}/${c.page_id}?fields=name&access_token=${encodeURIComponent(c.page_token)}`); return `connected to ${r.name}`; },
  },
  instagram: {
    label: "Instagram (business account)",
    help: "Needs an Instagram business account linked to a Facebook Page. Paste the Instagram user ID and an access token with instagram_content_publish. Every Instagram post needs an image URL.",
    fields: [["ig_user_id", "Instagram user ID", false], ["token", "Access token", true]],
    needsImage: true,
    async send(c, p) {
      if (!p.image_url) throw new Error("Instagram needs an image URL");
      const m = await postJSON(`${GRAPH}/${c.ig_user_id}/media`, { image_url: p.image_url, caption: fullText(p).slice(0, 2200), access_token: c.token });
      await sleep(3000);
      await postJSON(`${GRAPH}/${c.ig_user_id}/media_publish`, { creation_id: m.id, access_token: c.token });
      return "posted";
    },
    async test(c) { const r = await call(`${GRAPH}/${c.ig_user_id}?fields=username&access_token=${encodeURIComponent(c.token)}`); return `connected to @${r.username}`; },
  },
  discord: {
    label: "Discord channel",
    help: "In Discord: channel settings, Integrations, Webhooks, New webhook, Copy URL.",
    fields: [["webhook_url", "Webhook URL", true]],
    async send(c, p) {
      const res = await fetch(c.webhook_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: fullText(p).slice(0, 2000), embeds: p.image_url ? [{ image: { url: p.image_url } }] : undefined }), signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
      return "posted";
    },
    async test(c) { const r = await call(c.webhook_url); return `webhook for #${r.name || "channel"} works`; },
  },
  whatsapp: {
    label: "WhatsApp broadcast (Cloud API)",
    help: "Uses the WhatsApp Business Cloud API. Paste the phone number ID, a permanent access token and an approved template name whose body has one variable {{1}}. The post text goes into {{1}} and is sent to every number in the chosen contact list.",
    fields: [["phone_number_id", "Phone number ID", false], ["token", "Access token", true], ["template", "Approved template name", false], ["language", "Template language code (e.g. en)", false]],
    broadcast: "phone",
    async send(c, p, contacts) {
      if (!contacts.length) throw new Error("No phone numbers in the chosen contact list");
      let ok = 0, last = "";
      for (const ct of contacts) {
        const to = ct.phone.replace(/\D/g, "");
        try {
          await postJSON(`${GRAPH}/${c.phone_number_id}/messages`, {
            messaging_product: "whatsapp", to, type: "template",
            template: { name: c.template, language: { code: c.language || "en" }, components: [{ type: "body", parameters: [{ type: "text", text: fullText(p).replace(/\s*\n\s*/g, " ").slice(0, 1000) }] }] },
          }, { Authorization: `Bearer ${c.token}` });
          ok++;
        } catch (e) { last = e.message; }
        await sleep(80);
      }
      if (!ok) throw new Error(`0 of ${contacts.length} sent. ${last}`);
      return `sent to ${ok} of ${contacts.length}${last ? `. Last error: ${last}` : ""}`;
    },
    async test(c) { const r = await call(`${GRAPH}/${c.phone_number_id}?fields=display_phone_number&access_token=${encodeURIComponent(c.token)}`); return `connected to ${r.display_phone_number}`; },
  },
  email: {
    label: "Email broadcast (SMTP)",
    help: "Any SMTP provider works (Zoho, Gmail with an app password, Brevo, Amazon SES). The post is emailed to every address in the chosen contact list.",
    fields: [["host", "SMTP host", false], ["port", "SMTP port (587 or 465)", false], ["user", "SMTP username", false], ["pass", "SMTP password", true], ["from", "From address (Name <you@domain.com>)", false]],
    broadcast: "email",
    async send(c, p, contacts) {
      if (!contacts.length) throw new Error("No email addresses in the chosen contact list");
      const t = mailer(c);
      const subject = p.text.split("\n")[0].slice(0, 80);
      const esc = (s) => s.replace(/[&<>"]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[x]));
      const html = `<div style="font-family:sans-serif;font-size:16px;line-height:1.5">${p.image_url ? `<img src="${esc(p.image_url)}" style="max-width:100%"><br>` : ""}${esc(p.text).replace(/\n/g, "<br>")}${p.link ? `<p><a href="${esc(p.link)}">${esc(p.link)}</a></p>` : ""}</div>`;
      let ok = 0, last = "";
      for (const ct of contacts) {
        try { await t.sendMail({ from: c.from, to: ct.email, subject, text: fullText(p), html }); ok++; } catch (e) { last = e.message; }
      }
      if (!ok) throw new Error(`0 of ${contacts.length} sent. ${last}`);
      return `sent to ${ok} of ${contacts.length}${last ? `. Last error: ${last}` : ""}`;
    },
    async test(c) { await mailer(c).verify(); return "SMTP login works"; },
  },
  webhook: {
    label: "Webhook (your own app, Zapier, Make)",
    help: "Senda sends each post as JSON to this URL. Use it to reach any other app.",
    fields: [["url", "Webhook URL", false]],
    async send(c, p) {
      const res = await fetch(c.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "post.published", id: p.id, text: p.text, link: p.link, image_url: p.image_url }), signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
      return "delivered";
    },
    async test() { return "saved"; },
  },
};

function mailer(c) {
  const port = Number(c.port || 587);
  return nodemailer.createTransport({ host: c.host, port, secure: port === 465, auth: { user: c.user, pass: c.pass } });
}

export const publicTypes = () =>
  Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, { label: t.label, help: t.help, fields: t.fields.map(([key, label, secret]) => ({ key, label, secret })), broadcast: t.broadcast || null, needsImage: !!t.needsImage }]));
