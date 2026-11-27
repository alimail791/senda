(() => {
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rupees = (paise) => "₹" + (paise / 100).toLocaleString("en-IN");
const when = (d) => new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const toast = (m) => { const t = $("#toast"); t.textContent = m; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2600); };
const say = (el, text, ok) => { el.textContent = text; el.className = "msg " + (ok ? "ok" : "err"); };

async function api(path, opts = {}) {
  const res = await fetch(path, { method: opts.method || (opts.body ? "POST" : "GET"), headers: opts.body ? { "Content-Type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/api/auth")) { showAuth(); throw new Error("Please log in."); }
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}
async function busy(btn, fn) { btn.disabled = true; try { return await fn(); } finally { btn.disabled = false; } }

let ME = null, CHANNELS = [], LISTS = [];

// ---------- auth ----------
let mode = "signup";
function showAuth() {
  $("#shell").hidden = true; $("#auth").hidden = false;
  const s = mode === "signup";
  $("#authTitle").textContent = s ? "Create your free account" : "Log in to Senda";
  $("#nameRow").hidden = $("#bizRow").hidden = !s;
  $("#authBtn").textContent = s ? "Create account" : "Log in";
  $("#authForm").password.autocomplete = s ? "new-password" : "current-password";
  $("#authSwitch").innerHTML = s ? 'Already have an account? <a href="#login">Log in</a>' : 'New to Senda? <a href="#signup">Create a free account</a>';
  $("#authErr").textContent = "";
}
$("#authSwitch").addEventListener("click", (e) => { if (e.target.tagName === "A") { e.preventDefault(); mode = mode === "signup" ? "login" : "signup"; showAuth(); } });
$("#authForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  busy($("#authBtn"), async () => {
    try { await api(`/api/auth/${mode}`, { body: f }); location.hash = "#compose"; await boot(); }
    catch (err) { $("#authErr").textContent = err.message; }
  });
});
$("#logout").addEventListener("click", async () => { await api("/api/auth/logout", { body: {} }); mode = "login"; showAuth(); });

// ---------- shared ----------
function channelChips(el, name, selected = []) {
  el.innerHTML = CHANNELS.length
    ? CHANNELS.map((c) => `<label class="chip"><input type="checkbox" name="${name}" value="${c.id}" ${selected.includes(c.id) ? "checked" : ""}>${esc(c.name)}</label>`).join("")
    : '<span class="small">No channels yet. <a href="#channels">Connect one first.</a></span>';
}
function listOptions(el, withNone = true) {
  el.innerHTML = (withNone ? '<option value="">None</option>' : "") + LISTS.map((l) => `<option value="${esc(l.list)}">${esc(l.list)} (${l.total})</option>`).join("");
}
const isBroadcast = (id) => { const c = CHANNELS.find((x) => x.id === Number(id)); return c && ME.types[c.type].broadcast; };
const checked = (form, name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => Number(i.value));

async function loadBasics() {
  [CHANNELS, LISTS] = await Promise.all([api("/api/channels"), api("/api/contacts")]);
}

// ---------- compose ----------
function renderCompose() {
  channelChips($("#composeChannels"), "ch", CHANNELS.length <= 3 ? CHANNELS.map((c) => c.id) : []);
  listOptions($("#composeAudience"), false);
  updateAudience();
  const lim = ME.limits.postsPerMonth;
  $("#stats").innerHTML = `<div><span class="small">Posts this month</span><b>${ME.usage.posts}${lim ? ` / ${lim}` : ""}</b></div><div><span class="small">Channels</span><b>${CHANNELS.length}</b></div>`;
  const steps = [];
  if (!CHANNELS.length) steps.push('Connect your first channel in <a href="#channels">Channels</a>. Telegram and Discord take two minutes.');
  if (!LISTS.length) steps.push('For WhatsApp or email broadcasts, add a <a href="#contacts">contact list</a>.');
  if (ME.workspace.plan === "free") steps.push('Daily automations start on the <a href="#billing">Starter plan</a>.');
  $("#startNote").innerHTML = steps.length ? "<b>Getting started</b><ol>" + steps.map((s) => `<li>${s}</li>`).join("") + "</ol>" : "You're all set. Posts go out within a minute of their time.";
}
function updateAudience() { $("#audRow").hidden = !checked($("#composeForm"), "ch").some(isBroadcast); }
$("#composeChannels").addEventListener("change", updateAudience);
$("#whenSel").addEventListener("change", (e) => { $("#atRow").hidden = e.target.value !== "later"; });
$("#composeForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, d = Object.fromEntries(new FormData(f)), m = $("#composeMsg");
  const body = { text: d.text, link: d.link, image_url: d.image_url, channels: checked(f, "ch"), audience: $("#audRow").hidden ? "" : d.audience };
  if (d.when === "later") { if (!d.at) return say(m, "Choose a date and time."); body.schedule_at = new Date(d.at).toISOString(); }
  busy(f.querySelector("button[type=submit]"), async () => {
    try {
      await api("/api/posts", { body });
      f.text.value = ""; f.link.value = ""; f.image_url.value = "";
      say(m, body.schedule_at ? "Scheduled." : "Sending now. Check Posts for delivery.", true);
      ME.usage.posts++; renderCompose();
    } catch (err) { say(m, err.message); }
  });
});

// ---------- posts ----------
async function renderPosts() {
  const posts = await api("/api/posts");
  $("#postList").innerHTML = posts.length ? posts.map((p) => `
    <div class="item">
      <div class="row between"><span class="t">${when(p.run_at)}</span><span class="row"><span class="st ${p.status}">${p.status}</span>${p.status === "scheduled" ? `<button class="ghost danger" data-cancel="${p.id}">Cancel</button>` : ""}</span></div>
      <div>${esc(p.text).slice(0, 400)}</div>
      ${p.link ? `<div class="small">${esc(p.link)}</div>` : ""}
      <div class="dl">${p.deliveries.length ? p.deliveries.map((d) => `${esc(d.channel_name)}: <span class="st ${d.status}">${d.status}</span> ${esc(d.detail || "")}`).join("<br>") : `${p.source} · ${p.channel_ids.length} channel(s)`}</div>
    </div>`).join("") : '<p class="empty">No posts yet.</p>';
}
$("#refreshPosts").addEventListener("click", renderPosts);
$("#postList").addEventListener("click", async (e) => {
  const id = e.target.dataset.cancel; if (!id) return;
  try { await api(`/api/posts/${id}`, { method: "DELETE" }); toast("Cancelled"); renderPosts(); } catch (err) { toast(err.message); }
});

// ---------- channels ----------
function renderChannels() {
  $("#chList").innerHTML = CHANNELS.length ? CHANNELS.map((c) => `
    <div class="item row between"><div><div class="t">${esc(c.name)}</div><div class="small">${esc(ME.types[c.type]?.label || c.type)} · ID ${c.id}</div></div>
    <span class="row"><button class="ghost" data-test="${c.id}">Test</button><button class="ghost danger" data-del="${c.id}">Remove</button></span></div>`).join("")
    : '<p class="empty">No channels yet. Connect one on the right.</p>';
  const sel = $("#chType");
  if (!sel.options.length) { sel.innerHTML = Object.entries(ME.types).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join(""); chFields(); }
}
function chFields() {
  const t = ME.types[$("#chType").value];
  $("#chHelp").textContent = t.help;
  $("#chFields").innerHTML = t.fields.map((f) => `<label>${esc(f.label)}<input name="cfg_${f.key}" ${f.secret ? 'type="password" autocomplete="off"' : ""}></label>`).join("");
}
$("#chType").addEventListener("change", chFields);
$("#chForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, d = Object.fromEntries(new FormData(f)), config = {};
  for (const [k, v] of Object.entries(d)) if (k.startsWith("cfg_")) config[k.slice(4)] = v;
  busy(f.querySelector("button[type=submit]"), async () => {
    try {
      const r = await api("/api/channels", { body: { type: d.type, name: d.name, config } });
      say($("#chMsg"), `Connected: ${r.check}`, true); f.reset(); chFields();
      await loadBasics(); renderChannels();
    } catch (err) { say($("#chMsg"), err.message); }
  });
});
$("#chList").addEventListener("click", async (e) => {
  const { test, del } = e.target.dataset;
  try {
    if (test) toast((await api(`/api/channels/${test}/test`, { body: {} })).check);
    if (del && confirmInline(e.target)) { await api(`/api/channels/${del}`, { method: "DELETE" }); await loadBasics(); renderChannels(); toast("Removed"); }
  } catch (err) { toast(err.message); }
});
function confirmInline(btn) {
  if (btn.dataset.sure) return true;
  btn.dataset.sure = "1"; btn.textContent = "Click again to confirm";
  setTimeout(() => { delete btn.dataset.sure; btn.textContent = "Remove"; }, 4000);
  return false;
}

// ---------- contacts ----------
function renderContacts() {
  $("#ctList").innerHTML = LISTS.length ? LISTS.map((l) => `
    <div class="item row between"><div><div class="t">${esc(l.list)}</div><div class="small">${l.total} contacts · ${l.phones} phones · ${l.emails} emails</div></div>
    <button class="ghost danger" data-del="${esc(l.list)}">Remove</button></div>`).join("") : '<p class="empty">No contact lists yet.</p>';
}
$("#ctForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, d = Object.fromEntries(new FormData(f));
  busy(f.querySelector("button[type=submit]"), async () => {
    try {
      const r = await api("/api/contacts", { body: d });
      say($("#ctMsg"), `Added ${r.added}${r.skipped ? `, skipped ${r.skipped} lines without a phone or email` : ""}.`, true);
      f.rows.value = ""; await loadBasics(); renderContacts();
    } catch (err) { say($("#ctMsg"), err.message); }
  });
});
$("#ctList").addEventListener("click", async (e) => {
  const list = e.target.dataset.del; if (!list || !confirmInline(e.target)) return;
  try { await api(`/api/contacts/${encodeURIComponent(list)}`, { method: "DELETE" }); await loadBasics(); renderContacts(); toast("Removed"); } catch (err) { toast(err.message); }
});

// ---------- automations ----------
async function renderAutomations() {
  channelChips($("#auChannels"), "ch");
  listOptions($("#auAudience"));
  const list = await api("/api/automations");
  const name = (id) => CHANNELS.find((c) => c.id === id)?.name || "removed channel";
  $("#auList").innerHTML = list.length ? list.map((a) => `
    <div class="item">
      <div class="row between"><span class="t">${esc(a.time_hhmm)} · ${esc(a.name)}</span>
        <span class="row"><button class="ghost" data-toggle="${a.id}" data-on="${a.active}">${a.active ? "Pause" : "Resume"}</button><button class="ghost danger" data-del="${a.id}">Remove</button></span></div>
      <div class="small">${a.channel_ids.map(name).map(esc).join(", ")}${a.audience_list ? ` · list: ${esc(a.audience_list)}` : ""} · ${a.active ? `<b>${a.queued}</b> posts queued` : "paused"}</div>
      ${(a.items || []).map((i) => `<div class="qi"><span>${esc(i.text).slice(0, 200)}</span><button class="ghost" data-rmitem="${i.id}" aria-label="Remove">✕</button></div>`).join("")}
      <form class="addItems" data-id="${a.id}"><label>Add posts to the queue, one per line<textarea name="items" rows="3" placeholder="Today's offer: ..."></textarea></label><button>Add to queue</button></form>
    </div>`).join("") : `<p class="empty">${ME.limits.automations ? "No automations yet." : 'Daily automations start on the <a href="#billing">Starter plan</a>.'}</p>`;
}
$("#auForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, d = Object.fromEntries(new FormData(f));
  busy(f.querySelector("button[type=submit]"), async () => {
    try { await api("/api/automations", { body: { name: d.name, time: d.time, channels: checked(f, "ch"), audience: d.audience } }); say($("#auMsg"), "Created. Now add posts to its queue.", true); renderAutomations(); }
    catch (err) { say($("#auMsg"), err.message); }
  });
});
$("#auList").addEventListener("click", async (e) => {
  const { toggle, del, rmitem, on } = e.target.dataset;
  try {
    if (toggle) await api(`/api/automations/${toggle}`, { method: "PATCH", body: { active: on !== "true" } });
    else if (del) { if (!confirmInline(e.target)) return; await api(`/api/automations/${del}`, { method: "DELETE" }); }
    else if (rmitem) await api(`/api/queue-items/${rmitem}`, { method: "DELETE" });
    else return;
    renderAutomations();
  } catch (err) { toast(err.message); }
});
$("#auList").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try { const r = await api(`/api/automations/${f.dataset.id}/items`, { body: { items: f.items.value } }); toast(`${r.added} added to the queue`); renderAutomations(); } catch (err) { toast(err.message); }
});

// ---------- API ----------
async function renderApi() {
  const keys = await api("/api/keys");
  $("#keyList").innerHTML = keys.length ? keys.map((k) => `<div class="item row between"><div><code>${esc(k.prefix)}…</code><div class="small">created ${when(k.created_at)}${k.last_used_at ? ` · last used ${when(k.last_used_at)}` : ""}</div></div><button class="ghost danger" data-del="${k.id}">Revoke</button></div>`).join("") : `<p class="empty">${ME.limits.api || ME.user.admin ? "No API keys yet." : 'The API is on the <a href="#billing">Agency / API plan</a>.'}</p>`;
  $("#apiDoc").textContent = `curl ${location.origin}/v1/posts \\
  -H "Authorization: Bearer sk_live_..." \\
  -H "Content-Type: application/json" \\
  -d '{
    "text": "New batch starts Monday",
    "link": "https://example.com",
    "channels": ["telegram", "facebook", "whatsapp"],
    "audience": "Customers",
    "schedule_at": "2027-01-05T09:00:00+05:30"
  }'`;
}
$("#newKey").addEventListener("click", (e) => busy(e.target, async () => {
  try { const r = await api("/api/keys", { body: {} }); const box = $("#newKeyBox"); box.hidden = false; box.textContent = `${r.key}\n\nCopy this key now. It will not be shown again.`; say($("#keyMsg"), "Key created.", true); renderApi(); }
  catch (err) { say($("#keyMsg"), err.message); }
}));
$("#keyList").addEventListener("click", async (e) => {
  const id = e.target.dataset.del; if (!id) return;
  if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = "Click again to revoke"; return; }
  await api(`/api/keys/${id}`, { method: "DELETE" }); renderApi();
});

// ---------- billing ----------
const FEATURES = {
  free: ["3 channels", "30 posts a month", "Scheduling"],
  starter: ["All channels", "Unlimited posts", "2 daily automations"],
  growth: ["All channels", "Unlimited posts", "Unlimited automations"],
  agency: ["Everything in Growth", "Full API access", "Priority support"],
};
function renderBilling() {
  const cur = ME.workspace.plan;
  $("#planNow").innerHTML = `You are on <b>${esc(ME.plans[cur].label)}</b>${ME.workspace.plan_until && cur !== "free" ? `, paid until ${when(ME.workspace.plan_until)}` : ""}.`;
  $("#planCards").innerHTML = Object.entries(ME.plans).map(([k, p]) => `
    <div class="plan ${k === cur ? "on" : ""}"><b>${esc(p.label)}</b><span class="p">${p.price ? rupees(p.price) : "₹0"}<span class="small"> /month</span></span>
    <ul class="small">${FEATURES[k].map((f) => `<li>${f}</li>`).join("")}</ul>
    ${k === "free" ? "" : `<button class="${k === cur ? "" : "pri"}" data-plan="${k}">${k === cur ? "Add 30 days" : "Upgrade"}</button>`}</div>`).join("");
}
function loadRazorpay() {
  return new Promise((ok, no) => {
    if (window.Razorpay) return ok();
    const s = document.createElement("script"); s.src = "https://checkout.razorpay.com/v1/checkout.js"; s.onload = ok; s.onerror = () => no(new Error("Could not load Razorpay.")); document.head.appendChild(s);
  });
}
$("#planCards").addEventListener("click", (e) => {
  const plan = e.target.dataset.plan; if (!plan) return;
  busy(e.target, async () => {
    try {
      const o = await api("/api/billing/order", { body: { plan } });
      await loadRazorpay();
      new window.Razorpay({
        key: o.key_id, order_id: o.order_id, amount: o.amount, currency: "INR", name: "Senda", description: `${ME.plans[plan].label} plan, 30 days`,
        prefill: { name: o.name || "", email: o.email }, theme: { color: "#1d2bd8" },
        handler: async (r) => { try { await api("/api/billing/verify", { body: r }); toast("Payment received. Plan upgraded."); await boot(); location.hash = "#billing"; } catch (err) { toast(err.message); } },
      }).open();
    } catch (err) { toast(err.message); }
  });
});

// ---------- admin ----------
async function renderAdmin() {
  const d = await api("/api/admin");
  const planSel = (u) => `<select data-ws="${u.ws_id}">${Object.keys(ME.plans).map((p) => `<option ${p === u.plan ? "selected" : ""}>${p}</option>`).join("")}</select>`;
  $("#adUsers").innerHTML = "<tr><th>Email</th><th>Business</th><th>Plan</th><th>Until</th><th>Posts</th><th>Joined</th></tr>" + d.users.map((u) => `<tr><td>${esc(u.email)}</td><td>${esc(u.business)}</td><td>${planSel(u)}</td><td>${u.plan_until ? when(u.plan_until) : ""}</td><td>${u.posts}</td><td>${when(u.created_at)}</td></tr>`).join("");
  $("#adWait").innerHTML = "<tr><th>Name</th><th>Phone</th><th>Email</th><th>Business</th><th>Joined</th></tr>" + (d.waitlist.map((w) => `<tr><td>${esc(w.name)}</td><td>${esc(w.phone)}</td><td>${esc(w.email || "")}</td><td>${esc(w.business || "")}</td><td>${when(w.created_at)}</td></tr>`).join("") || '<tr><td colspan="5">No one yet.</td></tr>');
}
$("#adUsers").addEventListener("change", async (e) => {
  const ws = e.target.dataset.ws; if (!ws) return;
  try { await api("/api/admin/plan", { body: { ws_id: Number(ws), plan: e.target.value, days: 30 } }); toast("Plan set for 30 days"); renderAdmin(); } catch (err) { toast(err.message); }
});

// ---------- routing ----------
const VIEWS = { compose: renderCompose, posts: renderPosts, channels: renderChannels, contacts: renderContacts, automations: renderAutomations, api: renderApi, billing: renderBilling, admin: renderAdmin };
async function route() {
  const h = location.hash.slice(1);
  if (!ME) { if (h === "login" || h === "signup") { mode = h; showAuth(); } return; }
  const v = VIEWS[h] && (h !== "admin" || ME.user.admin) ? h : "compose";
  for (const k of Object.keys(VIEWS)) $("#v-" + k).hidden = k !== v;
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.hash === "#" + v));
  try { await VIEWS[v](); } catch (err) { toast(err.message); }
}
addEventListener("hashchange", route);

async function boot() {
  try { ME = await api("/api/me"); } catch { ME = null; if (location.hash === "#login") mode = "login"; showAuth(); return; }
  await loadBasics();
  $("#auth").hidden = true; $("#shell").hidden = false;
  $("#who").textContent = `${ME.workspace.name} · ${ME.plans[ME.workspace.plan].label} plan`;
  $("#adminTab").hidden = !ME.user.admin;
  route();
}
boot();
})();
