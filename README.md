# Kantor AI Bridge

Cloudflare Worker that connects the Kantor AI Web app
(https://kantor.redy.web.id) with the Telegram group "Kantor AI Muse".

## How it works

- Web app -> `POST /api/send` {persona, personaUsername, text} -> Worker sends
  the message into the Telegram group via the bridge bot, tagging the persona
  (e.g. `@ManyMuse1Bot (dari web — Redy): ...`).
- The persona's Muse (ManyMuse / ManyMuse 1 / 2 / 3) wakes on the mention and
  replies in the group.
- Telegram pushes the reply to the Worker via webhook (`POST /telegram-webhook`),
  the Worker stores it in D1.
- Web app polls `GET /api/messages?since=<id>` and renders new replies.

## Endpoints

- `POST /api/send` — {persona, personaUsername, text}
- `GET /api/messages?since=<id>&persona=<name>` — new replies from persona bots
- `POST /telegram-webhook` — Telegram webhook (set automatically by the Worker)
- `GET /api/health` — health check

## Deploy

Git import in the Cloudflare Dashboard (Workers & Pages -> Create -> Import a
repository), root directory `worker`, deploy command `npx wrangler deploy`.
Set the secret `TELEGRAM_BOT_TOKEN` (bridge bot token from BotFather) in the
Dashboard. D1 binding `DB` -> database `kantor-ai-bridge-db` (fill
`database_id` in `worker/wrangler.toml` after creating the database).

## Secrets

Never commit `TELEGRAM_BOT_TOKEN`. It lives only as a Cloudflare Worker secret.
