// Builds Senda's SEO landing pages, AI-search files and sitemap into public/.
// Run: npm run seo   (re-run after editing scripts/seo-data.mjs)
import { writeFileSync, readFileSync } from "node:fs";
import { SITE, PLANS, CHANNELS, COMMON_FAQ, PAGES } from "./seo-data.mjs";

const OUT = new URL("../public/", import.meta.url);
const today = new Date().toISOString().slice(0, 10);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inr = (n) => "₹" + n.toLocaleString("en-IN");
const bySlug = Object.fromEntries(PAGES.map((p) => [p.slug, p]));
const signup = (slug) => `/app?utm_source=seo&amp;utm_medium=organic&amp;utm_campaign=${slug}#signup`;

const GTM_HEAD = `<!-- Google Tag Manager -->
<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','GTM-PB74ZB2N');</script>
<!-- End Google Tag Manager -->`;
const GTM_BODY = `<!-- Google Tag Manager (noscript) -->
<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-PB74ZB2N"
height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>
<!-- End Google Tag Manager (noscript) -->`;

const ORG = { "@type": "Organization", "@id": SITE + "/#org", name: "Senda", url: SITE + "/", parentOrganization: { "@type": "Organization", name: "VasulBook", url: "https://vasulbook.com" } };
const APP = {
  "@type": "SoftwareApplication", "@id": SITE + "/#app", name: "Senda", url: SITE + "/",
  applicationCategory: "BusinessApplication", operatingSystem: "Web",
  description: "Write once and publish to Facebook, Instagram, YouTube, X, LinkedIn, Telegram, WhatsApp broadcasts, SMS and email from one dashboard or one API call, with daily automations and an AI writer in Indian languages.",
  publisher: { "@id": SITE + "/#org" },
  offers: PLANS.map((p) => ({ "@type": "Offer", name: p.name, price: String(p.price), priceCurrency: "INR", description: p.items.join(", ") + (p.price ? " (per month, excluding GST)" : "") })),
};
const faqLd = (faq) => ({ "@type": "FAQPage", mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) });
const crumbs = (items) => ({ "@type": "BreadcrumbList", itemListElement: items.map(([name, url], i) => ({ "@type": "ListItem", position: i + 1, name, item: SITE + url })) });

function footerLinks() {
  const groups = {};
  for (const p of PAGES) (groups[p.group] ||= []).push(p);
  return Object.entries(groups).map(([g, ps]) => `<div><b>${esc(g)}</b>${ps.map((p) => `<a href="/${p.slug}">${esc(p.nav)}</a>`).join("")}</div>`).join("")
    + `<div><b>Senda</b><a href="/pricing">Pricing</a><a href="/faq">FAQ</a><a href="/about">About Senda</a><a href="/solutions">All solutions</a><a href="/demo">Live demo</a><a href="/app#login">Log in</a></div>`;
}

function layout({ path, title, desc, body, ld }) {
  const url = SITE + path;
  const graph = { "@context": "https://schema.org", "@graph": [ORG, APP, ...ld] };
  return `<!DOCTYPE html>
<html lang="en-IN"><head><meta charset="utf-8">
${GTM_HEAD}
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">
<meta name="robots" content="index,follow,max-snippet:-1,max-image-preview:large">
<meta property="og:type" content="website"><meta property="og:site_name" content="Senda">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${url}">
<meta name="twitter:card" content="summary">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Spectral:wght@500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/seo.css">
<script type="application/ld+json">${JSON.stringify(graph).replace(/</g, "\\u003c")}</script>
</head><body>
${GTM_BODY}
<header class="top"><a class="logo" href="/">Senda</a><nav><a href="/solutions">Solutions</a><a href="/pricing">Pricing</a><a href="/faq">FAQ</a><a href="/demo">Live demo</a></nav><span class="row"><a class="login" href="/app#login">Log in</a><a class="btn pri" href="${signup(path.slice(1) || "home")}">Start free</a></span></header>
<main>
${body}
</main>
<footer><div class="wrap fgrid">${footerLinks()}</div><div class="wrap fine">Senda · a VasulBook product · Prices in Indian rupees, excluding GST.</div></footer>
</body></html>
`;
}

const cta = (slug, h = "Start free today") => `<section class="band cta"><div class="wrap">
 <h2>${esc(h)}</h2>
 <p>Free plan with 30 posts a month and no card needed. Paid plans from ₹499 a month by UPI or card.</p>
 <div class="row"><a class="btn pri" href="${signup(slug)}">Create a free account</a><a class="btn" href="/demo">See the live demo</a><a class="btn" href="/#join">Request a call back</a></div>
</div></section>`;

const faqHtml = (faq) => `<div class="faq">${faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}</div>`;
const plansHtml = () => `<div class="grid4">${PLANS.map((p) => `<div class="plan${p.name === "Growth" ? " hl" : ""}"><b>${esc(p.name)}${p.name === "Growth" ? " · most popular" : ""}</b><span class="p">${inr(p.price)}${p.price ? '<span class="who"> /month</span>' : ""}</span><span class="who">${esc(p.who)}</span><ul>${p.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>`).join("")}</div>`;
const chansHtml = () => `<div class="chans">${CHANNELS.map((c) => `<span>${esc(c)}</span>`).join("")}</div>`;

// ---------- landing pages ----------
const urls = [{ loc: "/", pri: "1.0" }];
for (const p of PAGES) {
  const path = "/" + p.slug;
  const body = `<section class="band hero"><div class="wrap">
 <p class="crumb"><a href="/">Senda</a> › <a href="/solutions">${esc(p.group)}</a> › ${esc(p.nav)}</p>
 <h1>${esc(p.h1)}</h1>
 <p class="lead">${esc(p.lead)}</p>
 <div class="row"><a class="btn pri" href="${signup(p.slug)}">Start free</a><a class="btn" href="/demo">See the demo</a></div>
 <p class="tag">Free plan, no card needed. Paid plans from ₹499/month by UPI or card.</p>
</div></section>
<section class="band soft"><div class="wrap">
 <h2>What you get</h2>
 <div class="grid2">${p.points.map(([h, t]) => `<div class="feat"><h3>${esc(h)}</h3><p>${esc(t)}</p></div>`).join("")}</div>
</div></section>
${p.code ? `<section class="band"><div class="wrap"><h2>Example request</h2><pre>${esc(p.code)}</pre></div></section>` : ""}
<section class="band"><div class="wrap two">
 <div><h2>How it works</h2><ol class="steps"><li><b>Create a free account</b> and add your brand.</li><li><b>Connect your channels</b>: social pages, WhatsApp Business, SMS provider and email.</li><li><b>Write once</b>, or let the AI writer draft posts for you.</li><li><b>Send now, schedule, or automate daily.</b> Track clicks by channel.</li></ol></div>
 <div><h2>Popular uses</h2><ul class="ticks">${p.uses.map((u) => `<li>${esc(u)}</li>`).join("")}</ul></div>
</div></section>
<section class="band soft"><div class="wrap"><h2>Channels you can post to</h2>${chansHtml()}</div></section>
<section class="band"><div class="wrap"><h2>Pricing in rupees</h2>${plansHtml()}<p class="tag">Prices exclude GST. WhatsApp and SMS message charges are billed by Meta and your SMS provider directly, with no Senda markup.</p></div></section>
<section class="band soft"><div class="wrap"><h2>Questions people ask</h2>${faqHtml(p.faq)}</div></section>
<section class="band"><div class="wrap"><h2>Related</h2><div class="rel">${p.related.map((s) => `<a href="/${s}"><b>${esc(bySlug[s].nav)}</b><span>${esc(bySlug[s].desc)}</span></a>`).join("")}</div></div></section>
${cta(p.slug)}`;
  writeFileSync(new URL(p.slug + ".html", OUT), layout({ path, title: p.title, desc: p.desc, body, ld: [faqLd(p.faq), crumbs([["Senda", "/"], [p.group, "/solutions"], [p.nav, path]])] }));
  urls.push({ loc: path, pri: "0.8" });
}

// ---------- solutions hub ----------
{
  const groups = {};
  for (const p of PAGES) (groups[p.group] ||= []).push(p);
  const body = `<section class="band hero"><div class="wrap"><h1>What you can do with Senda</h1><p class="lead">One dashboard to post on social media and send WhatsApp broadcasts, SMS and email, with daily automations and an AI writer in Indian languages.</p></div></section>
${Object.entries(groups).map(([g, ps]) => `<section class="band soft"><div class="wrap"><h2>${esc(g)}</h2><div class="rel">${ps.map((p) => `<a href="/${p.slug}"><b>${esc(p.nav)}</b><span>${esc(p.desc)}</span></a>`).join("")}</div></div></section>`).join("")}
${cta("solutions")}`;
  writeFileSync(new URL("solutions.html", OUT), layout({ path: "/solutions", title: "Senda Solutions: WhatsApp, SMS, Email & Social Media Tools | Senda", desc: "All the ways businesses in India use Senda: WhatsApp broadcasts, bulk SMS, email campaigns, social media scheduling, AI posts and a posting API.", body, ld: [crumbs([["Senda", "/"], ["Solutions", "/solutions"]])] }));
  urls.push({ loc: "/solutions", pri: "0.9" });
}

// ---------- pricing ----------
const pricingFaq = [COMMON_FAQ.free, COMMON_FAQ.gst, COMMON_FAQ.whatsappCost, COMMON_FAQ.pay,
  ["Can I change plans later?", "Yes. Start on Free and move to Starter, Growth or Agency / API from your dashboard when you need more."]];
{
  const body = `<section class="band hero"><div class="wrap"><h1>Senda pricing</h1><p class="lead">Simple monthly plans in Indian rupees. Start free, no card needed.</p></div></section>
<section class="band soft"><div class="wrap">${plansHtml()}<p class="tag">Prices exclude GST. You connect your own WhatsApp Business and SMS accounts, so Meta and your SMS provider bill message charges to you directly at their own rates. Senda adds nothing on top.</p></div></section>
<section class="band"><div class="wrap"><h2>Pricing questions</h2>${faqHtml(pricingFaq)}</div></section>
${cta("pricing")}`;
  writeFileSync(new URL("pricing.html", OUT), layout({ path: "/pricing", title: "Senda Pricing: Free, ₹499, ₹1,499 and ₹4,999 Plans | Senda", desc: "Senda plans: Free (₹0), Starter ₹499/month, Growth ₹1,499/month, Agency / API ₹4,999/month. Pay by UPI or card. No markup on WhatsApp or SMS charges.", body, ld: [faqLd(pricingFaq), crumbs([["Senda", "/"], ["Pricing", "/pricing"]])] }));
  urls.push({ loc: "/pricing", pri: "0.9" });
}

// ---------- FAQ (all questions, deduplicated) ----------
const allFaq = [];
{
  const seen = new Set();
  for (const [q, a] of [...Object.values(COMMON_FAQ), ...PAGES.flatMap((p) => p.faq), ...pricingFaq]) if (!seen.has(q)) { seen.add(q); allFaq.push([q, a]); }
  const body = `<section class="band hero"><div class="wrap"><h1>Senda FAQ</h1><p class="lead">Answers about channels, pricing, WhatsApp, SMS, the AI writer and the API.</p></div></section>
<section class="band soft"><div class="wrap">${faqHtml(allFaq)}</div></section>
${cta("faq")}`;
  writeFileSync(new URL("faq.html", OUT), layout({ path: "/faq", title: "Senda FAQ: WhatsApp, SMS, Email & Social Media Posting | Senda", desc: "Frequently asked questions about Senda: supported channels, rupee pricing, WhatsApp and SMS charges, the AI writer in Indian languages and the posting API.", body, ld: [faqLd(allFaq), crumbs([["Senda", "/"], ["FAQ", "/faq"]])] }));
  urls.push({ loc: "/faq", pri: "0.7" });
}

// ---------- About (fact sheet written for AI assistants and search engines) ----------
const facts = [
  ["What it is", "Senda is a web app that publishes one post to social media, Telegram, Discord, WhatsApp broadcasts, SMS and email from one dashboard or one API call."],
  ["Who makes it", "Senda is a VasulBook product (vasulbook.com)."],
  ["Who it is for", "Indian shops and local businesses, coaching centres and tutors, schools, clinics, digital marketing agencies and developers."],
  ["Channels", CHANNELS.join(", ") + "."],
  ["Key features", "Scheduling; daily automations that post the next item from a content queue; an AI writer in English, Tamil, Hindi, Malayalam and more; contact lists for broadcasts; click tracking by channel and day; REST API and webhooks."],
  ["Pricing", PLANS.map((p) => `${p.name} ${inr(p.price)}${p.price ? "/month" : ""}`).join("; ") + ". Prices exclude GST. Paid by UPI or card."],
  ["Message charges", "Users connect their own WhatsApp Business and SMS (MSG91 or Twilio) accounts; Meta and the SMS provider bill message charges directly. Senda adds no markup."],
  ["Website", SITE + "/"],
  ["Sign up", SITE + "/app#signup (free plan, no card needed)"],
];
{
  const body = `<section class="band hero"><div class="wrap"><h1>About Senda</h1><p class="lead">Senda helps Indian businesses stay visible every day by posting once to every channel their customers use.</p></div></section>
<section class="band soft"><div class="wrap"><h2>Senda at a glance</h2><dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></div></section>
<section class="band"><div class="wrap"><h2>Pages</h2><div class="rel">${PAGES.map((p) => `<a href="/${p.slug}"><b>${esc(p.nav)}</b><span>${esc(p.desc)}</span></a>`).join("")}</div></div></section>
${cta("about")}`;
  writeFileSync(new URL("about.html", OUT), layout({ path: "/about", title: "About Senda: Multi-Channel Posting & Broadcast Tool for India | Senda", desc: "Senda is a VasulBook product that publishes one post to social media, WhatsApp broadcasts, SMS and email, priced in rupees from ₹0 to ₹4,999 a month.", body, ld: [{ "@type": "AboutPage", url: SITE + "/about", about: { "@id": SITE + "/#app" } }, crumbs([["Senda", "/"], ["About", "/about"]])] }));
  urls.push({ loc: "/about", pri: "0.7" });
}
urls.push({ loc: "/demo", pri: "0.6" });

// ---------- llms.txt (summary for AI assistants: ChatGPT, Claude, Perplexity, Gemini) ----------
writeFileSync(new URL("llms.txt", OUT), `# Senda

> Senda (${SITE}) is a VasulBook product for Indian businesses: write a post once and publish it to social media, Telegram, Discord, WhatsApp broadcasts, SMS and email from one dashboard or one API call. Daily automations and an AI writer in Indian languages keep accounts active every day. Priced in rupees, free plan available.

${facts.map(([k, v]) => `- ${k}: ${v}`).join("\n")}

## Pages

- [Pricing](${SITE}/pricing): plans and what each includes
- [FAQ](${SITE}/faq): answers about channels, charges, AI writer and API
- [About](${SITE}/about): fact sheet
- [Live demo](${SITE}/demo)
${PAGES.map((p) => `- [${p.nav}](${SITE}/${p.slug}): ${p.desc}`).join("\n")}

## Optional

- [Full text for AI assistants](${SITE}/llms-full.txt)
`);

writeFileSync(new URL("llms-full.txt", OUT), `# Senda: full reference

${facts.map(([k, v]) => `${k}: ${v}`).join("\n")}

## Plans
${PLANS.map((p) => `- ${p.name}, ${inr(p.price)}${p.price ? " per month excluding GST" : ""}, for ${p.who.toLowerCase()}: ${p.items.join("; ")}`).join("\n")}

${PAGES.map((p) => `## ${p.h1}
URL: ${SITE}/${p.slug}
${p.lead}
${p.points.map(([h, t]) => `- ${h}: ${t}`).join("\n")}
Popular uses: ${p.uses.join("; ")}.
`).join("\n")}
## FAQ
${allFaq.map(([q, a]) => `Q: ${q}\nA: ${a}`).join("\n\n")}
`);

// ---------- robots.txt and sitemap.xml ----------
writeFileSync(new URL("robots.txt", OUT), `# Search engines and AI assistants (ChatGPT, Claude, Perplexity, Gemini) may read and cite public pages
User-agent: *
User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: PerplexityBot
User-agent: Google-Extended
Allow: /
Disallow: /admin
Disallow: /api/
Disallow: /v1/
Disallow: /r/

Sitemap: ${SITE}/sitemap.xml
`);

writeFileSync(new URL("sitemap.xml", OUT), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${SITE}${u.loc}</loc><lastmod>${today}</lastmod><priority>${u.pri}</priority></url>`).join("\n")}
</urlset>
`);

console.log(`Built ${PAGES.length} landing pages + solutions, pricing, faq, about, llms.txt, llms-full.txt, robots.txt, sitemap.xml (${urls.length} URLs)`);
