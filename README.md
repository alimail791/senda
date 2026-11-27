# Senda

Write once, publish everywhere, every day. Senda posts to Facebook Pages, Instagram, Telegram, Discord, WhatsApp broadcasts (Cloud API), email lists (SMTP) and webhooks from one dashboard or one API call, on a schedule or as a daily automation.

Live at https://senda.vasulbook.com

## What's in the MVP

- Sign up and log in (email and password), one workspace per account
- Channels: Telegram, Facebook Page, Instagram business, Discord, WhatsApp Cloud API template broadcast, SMTP email broadcast, generic webhook. Credentials are encrypted with AES-256-GCM.
- Contact lists pasted from Excel (name, phone, email per line)
- Compose: post now or schedule, with per-channel delivery status
- Daily automations: post the next item from a content queue once a day at a set time (India time)
- Plans: Free, Starter ₹499, Growth ₹1,499, Agency / API ₹4,999 per 30 days, paid through Razorpay Checkout
- Public API: `POST /v1/posts`, `GET /v1/posts/:id`, `DELETE /v1/posts/:id`, `GET /v1/channels` with `Authorization: Bearer sk_live_...`
- Admin page (for emails in `ADMIN_EMAILS`): users, set plans, website call-back requests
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
| `ADMIN_EMAILS` | no | Comma-separated emails that see the Admin tab |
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

YouTube and Shorts, X, LinkedIn, Threads, Pinterest, Google Business Profile, SMS, AI writer for the content queue, click and reply analytics.
