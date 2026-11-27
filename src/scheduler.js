import { q, one, all, pool } from "./db.js";
import { TYPES } from "./channels.js";
import { decrypt } from "./crypto.js";

const TZ = "Asia/Kolkata";

// Today's date and HH:MM in India time.
export function nowIST() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

// Daily automations: once a day after their time, take the next unused queue item and turn it into a post.
async function runAutomations() {
  const { date, time } = nowIST();
  const due = await all(
    `UPDATE automations SET last_run_date = $1
     WHERE active AND time_hhmm <= $2 AND (last_run_date IS NULL OR last_run_date < $1::date)
     RETURNING *`, [date, time]);
  for (const a of due) {
    const item = await one(
      `UPDATE queue_items SET used_at = now() WHERE id = (
         SELECT id FROM queue_items WHERE automation_id = $1 AND used_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`, [a.id]);
    if (!item) { console.log(`automation ${a.id}: queue empty, skipped today`); continue; }
    await q(
      `INSERT INTO posts (workspace_id, text, link, image_url, channel_ids, audience_list, status, run_at, source)
       VALUES ($1,$2,$3,$4,$5,$6,'scheduled',now(),'automation')`,
      [a.workspace_id, item.text, item.link, item.image_url, a.channel_ids, a.audience_list]);
  }
}

export async function deliver(post) {
  const channels = await all("SELECT * FROM channels WHERE workspace_id=$1 AND id = ANY($2)", [post.workspace_id, post.channel_ids]);
  let sent = 0;
  for (const ch of channels) {
    const t = TYPES[ch.type];
    const d = await one("INSERT INTO deliveries (post_id, channel_id, channel_name, status) VALUES ($1,$2,$3,'pending') RETURNING id", [post.id, ch.id, ch.name]);
    let status = "failed", detail = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        let contacts = [];
        if (t.broadcast) {
          const col = t.broadcast;
          contacts = post.audience_list
            ? await all(`SELECT DISTINCT ON (${col}) name, phone, email FROM contacts WHERE workspace_id=$1 AND list=$2 AND coalesce(${col},'') <> '' LIMIT 5000`, [post.workspace_id, post.audience_list])
            : [];
        }
        detail = await t.send(decrypt(ch.config_enc), post, contacts);
        status = "sent";
        break;
      } catch (e) {
        detail = e.message;
        if (/needs an image|No phone|No email/.test(detail)) break;
      }
    }
    if (status === "sent") sent++;
    await q("UPDATE deliveries SET status=$2, detail=$3, updated_at=now() WHERE id=$1", [d.id, status, String(detail).slice(0, 500)]);
  }
  const missing = post.channel_ids.length - channels.length;
  const final = sent === 0 ? "failed" : sent === channels.length && !missing ? "sent" : "partial";
  await q("UPDATE posts SET status=$2 WHERE id=$1", [post.id, final]);
  return final;
}

async function runPosts() {
  const due = await all(
    `UPDATE posts SET status='sending' WHERE id IN (
       SELECT id FROM posts WHERE status='scheduled' AND run_at <= now() ORDER BY run_at LIMIT 10 FOR UPDATE SKIP LOCKED)
     RETURNING *`);
  for (const p of due) {
    try { await deliver(p); } catch (e) {
      console.error("post", p.id, e);
      await q("UPDATE posts SET status='failed' WHERE id=$1", [p.id]);
    }
  }
}

let busy = false;
export function startScheduler() {
  // Posts stuck in 'sending' from a restart go back to the queue.
  q("UPDATE posts SET status='scheduled' WHERE status='sending' AND run_at < now() - interval '15 minutes'").catch(() => {});
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await runAutomations(); await runPosts(); } catch (e) { console.error("scheduler", e); } finally { busy = false; }
  };
  setInterval(tick, 20000);
  setTimeout(tick, 3000);
}
