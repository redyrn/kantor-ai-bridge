// Kantor AI Bridge — Cloudflare Worker
// Bridges the Kantor AI Web app (https://kantor.redy.web.id) with the
// Telegram group "Kantor AI Muse" (-5433535175).
// - Web app -> Worker (POST /api/send) -> Telegram group (via bridge bot, tagging the persona)
// - Persona bots reply in the group -> Telegram webhook -> Worker stores in D1
// - Web app polls Worker (GET /api/messages) for new replies.
// No build step: vanilla Worker, wrangler bundles src/worker.ts directly.

export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  GROUP_CHAT_ID: string; // e.g. "-5433535175"
  WORKER_URL: string;    // e.g. "https://kantor-ai-bridge.<subdomain>.workers.dev"
}

// Telegram username -> persona display name (must match the web app's persona names)
const PERSONA_BY_USERNAME: Record<string, string> = {
  "ManyMuseBot": "ManyMuse",
  "ManyMuse1Bot": "ManyMuse 1",
  "ManyMuse2Bot": "ManyMuse 2",
  "ManyMuse3Bot": "ManyMuse 3",
};

const ALLOWED_ORIGINS = [
  "https://kantor.redy.web.id",
  "https://kantor-ai-web.pages.dev",
  "http://localhost:8787",
];

function corsHeaders(origin: string | null): Record<string, string> {
  const allow = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data: unknown, status = 200, origin: string | null = null): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

async function ensureSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_message_id INTEGER,
        direction TEXT NOT NULL,
        persona TEXT,
        from_name TEXT,
        from_username TEXT,
        text TEXT,
        created_at INTEGER NOT NULL
      )`
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at)`)
    .run();
  // Shared task workspace: the web app publishes tasks here, the Muse team
  // (via Telegram + mandor relay) works them, results flow back to the web.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'CLAIM',
        result TEXT,
        relayed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at)`)
    .run();
}

async function tgApi(env: Env, method: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

let webhookEnsured = false;
async function ensureWebhook(env: Env): Promise<void> {
  if (webhookEnsured) return;
  webhookEnsured = true;
  try {
    await tgApi(env, "setWebhook", { url: `${env.WORKER_URL.replace(/\/+$/, "")}/telegram-webhook` });
  } catch {
    // Non-fatal: webhook will be retried on the next isolate / request.
    webhookEnsured = false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Telegram webhook: Telegram POSTs group updates here.
    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      try {
        const update = (await request.json()) as {
          message?: {
            message_id: number;
            chat?: { id: number };
            from?: { username?: string; first_name?: string };
            text?: string;
          };
        };
        const msg = update.message;
        if (msg && String(msg.chat?.id) === env.GROUP_CHAT_ID && msg.text) {
          const username = msg.from?.username || "";
          const persona = PERSONA_BY_USERNAME[username];
          if (persona) {
            await ensureSchema(env.DB);
            await env.DB.prepare(
              `INSERT INTO messages (telegram_message_id, direction, persona, from_name, from_username, text, created_at)
               VALUES (?, 'telegram_to_web', ?, ?, ?, ?, ?)`
            )
              .bind(
                msg.message_id,
                persona,
                msg.from?.first_name || persona,
                username,
                msg.text,
                Date.now()
              )
              .run();
          }
        }
      } catch {
        // Never fail the webhook; Telegram retries on non-200.
      }
      return json({ ok: true }, 200, origin);
    }

    // Web app -> Telegram group (via bridge bot, tagging the persona).
    if (url.pathname === "/api/send" && request.method === "POST") {
      try {
        const body = (await request.json()) as {
          persona?: string;
          personaUsername?: string;
          text?: string;
        };
        const text = String(body.text || "").trim();
        const persona = String(body.persona || "ManyMuse");
        const personaUsername = String(body.personaUsername || "ManyMuseBot");
        if (!text) return json({ ok: false, error: "text kosong" }, 400, origin);
        await ensureSchema(env.DB);
        await ensureWebhook(env);
        const messageText = `@${personaUsername} (dari web — Redy): ${text}`;
        const sent = (await tgApi(env, "sendMessage", {
          chat_id: env.GROUP_CHAT_ID,
          text: messageText,
        })) as { ok?: boolean; result?: { message_id?: number } };
        if (!sent.ok) return json({ ok: false, error: "Telegram menolak kirim" }, 502, origin);
        const row = await env.DB.prepare(
          `INSERT INTO messages (telegram_message_id, direction, persona, from_name, from_username, text, created_at)
           VALUES (?, 'web_to_telegram', ?, 'Redy (web)', 'web', ?, ?)`
        )
          .bind(sent.result?.message_id ?? null, persona, text, Date.now())
          .run();
        return json(
          { ok: true, id: row.meta.last_row_id, telegram_message_id: sent.result?.message_id },
          200,
          origin
        );
      } catch (e) {
        return json({ ok: false, error: String(e) }, 500, origin);
      }
    }

    // Web app polls for new replies from the persona bots.
    if (url.pathname === "/api/messages" && request.method === "GET") {
      try {
        const since = Number(url.searchParams.get("since") || "0");
        const persona = url.searchParams.get("persona") || "";
        await ensureSchema(env.DB);
        const query = persona
          ? env.DB.prepare(
              `SELECT id, persona, from_name, text, created_at FROM messages
               WHERE direction = 'telegram_to_web' AND id > ? AND persona = ?
               ORDER BY id ASC LIMIT 50`
            ).bind(since, persona)
          : env.DB.prepare(
              `SELECT id, persona, from_name, text, created_at FROM messages
               WHERE direction = 'telegram_to_web' AND id > ?
               ORDER BY id ASC LIMIT 50`
            ).bind(since);
        const { results } = await query.all();
        return json({ ok: true, messages: results || [] }, 200, origin);
      } catch (e) {
        return json({ ok: false, error: String(e) }, 500, origin);
      }
    }

    // Shared task workspace: web app publishes tasks, Muse team works them.
    // POST /api/tasks — upsert a task {id, text, assignee, status, result}
    if (url.pathname === "/api/tasks" && request.method === "POST") {
      try {
        const body = (await request.json()) as {
          id?: string;
          text?: string;
          assignee?: string;
          status?: string;
          result?: string;
          relayed?: boolean;
        };
        const id = String(body.id || "");
        if (!id) return json({ ok: false, error: "id kosong" }, 400, origin);
        const now = Date.now();
        await ensureSchema(env.DB);
        const existing = await env.DB.prepare(`SELECT id FROM tasks WHERE id = ?`)
          .bind(id)
          .first();
        if (existing) {
          await env.DB.prepare(
            `UPDATE tasks SET text = COALESCE(?, text), assignee = COALESCE(?, assignee),
             status = COALESCE(?, status), result = COALESCE(?, result),
             relayed = COALESCE(?, relayed), updated_at = ? WHERE id = ?`
          )
            .bind(
              body.text ?? null,
              body.assignee ?? null,
              body.status ?? null,
              body.result ?? null,
              body.relayed === undefined ? null : body.relayed ? 1 : 0,
              now,
              id
            )
            .run();
        } else {
          await env.DB.prepare(
            `INSERT INTO tasks (id, text, assignee, status, result, relayed, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              id,
              String(body.text || ""),
              String(body.assignee || ""),
              String(body.status || "CLAIM"),
              body.result ? String(body.result) : null,
              body.relayed ? 1 : 0,
              now,
              now
            )
            .run();
        }
        return json({ ok: true, id }, 200, origin);
      } catch (e) {
        return json({ ok: false, error: String(e) }, 500, origin);
      }
    }

    // GET /api/tasks?since=<ms>&unrelayed=1 — list tasks (newest first).
    if (url.pathname === "/api/tasks" && request.method === "GET") {
      try {
        const since = Number(url.searchParams.get("since") || "0");
        const unrelayed = url.searchParams.get("unrelayed") === "1";
        await ensureSchema(env.DB);
        const query = unrelayed
          ? env.DB.prepare(
              `SELECT id, text, assignee, status, result, relayed, created_at, updated_at
               FROM tasks WHERE relayed = 0 AND updated_at > ? ORDER BY updated_at ASC LIMIT 50`
            ).bind(since)
          : env.DB.prepare(
              `SELECT id, text, assignee, status, result, relayed, created_at, updated_at
               FROM tasks WHERE updated_at > ? ORDER BY updated_at ASC LIMIT 100`
            ).bind(since);
        const { results } = await query.all();
        return json({ ok: true, tasks: results || [] }, 200, origin);
      } catch (e) {
        return json({ ok: false, error: String(e) }, 500, origin);
      }
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "kantor-ai-bridge" }, 200, origin);
    }

    return json({ ok: false, error: "not found" }, 404, origin);
  },
};
