# Senda

Write once, publish everywhere, every day. Senda posts to Facebook Pages, Instagram, Threads, X, LinkedIn, Pinterest, YouTube (videos and Shorts), Google Business Profile, Telegram, Discord, WhatsApp broadcasts (Cloud API), SMS (MSG91, Twilio), email lists (SMTP) and webhooks from one dashboard or one API call, on a schedule or as a daily automation.

Live at https://senda.vasulbook.com

## Features

- Sign up and log in (email and password), one workspace per account
- Channels: all of the above. Customers paste their own tokens; credentials are encrypted with AES-256-GCM.
- Contact lists pasted from Excel (name, phone, email per line)
- Compose: post now or schedule, with per-channel delivery status
- Daily automations: post the next item from a content queue once a day at a set time (India time)
- AI writer (Growth and Agency): fills an automation's queue from a short brief, in Indian languages
- Analytics: every link becomes a tracked /r/ short link; clicks by day, channel, top posts, best hour
- Plans: Free, Starter ₹499, Growth ₹1,499, Agency / API ₹4,999 per 30 days, paid through Razorpay Checkout
- Public API: `POST /v1/posts`, `GET /v1/posts/:id`, `DELETE /v1/posts/:id`, `GET /v1/channels` with `Authorization: Bearer sk_live_...`
- Admin dashboard at `/admin` with its own username and password: customers, plans, revenue, payments, failed deliveries, call-back requests. On first start a one-time ADMIN SETUP CODE is printed in the logs; use it at /admin to create the admin login.
- Website (`/`), interactive demo (`/demo`), dashboard (`/app`)

## Run locally

```
npm install
DATABASE_URL=postgres://user@localhost:5432/senda npm run dev
```

Tables are created on start.

## Environment variables

| Name | Required | What it does |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `ANTHROPIC_API_KEY` | for the AI writer | Claude API key. `AI_MODEL` optionally overrides the model (default claude-haiku-5-5). |
| `PUBLIC_URL` | no | Base for tracked links (default https://senda.vasulbook.com) |
| `LINKEDIN_VERSION` | no | LinkedIn API version header, YYYYMM (default 202610) |
| `ENCRYPTION_KEY` | recommended | 64 hex characters used to encrypt channel credentials. If missing, one is generated and stored in the database. |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | for payments | Turns on plan upgrades by UPI or card |
| `PORT` | no | Set by Railway |

## Layout

- `src/server.js`: routes, auth, plans, billing, public API
- `src/channels.js`: one entry per channel type (fields, send, test)
- `src/scheduler.js`: runs every 20 seconds; sends due posts and runs daily automations
- `src/db.js`: Postgres pool and schema
- `public/`: website, demo and dashboard

## Coming next

TikTok, Snapchat, Reddit and ShareChat; one-click "Connect with Facebook / Google" logins instead of pasting tokens.
