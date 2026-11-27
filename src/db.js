import pg from "pg";

pg.types.setTypeParser(1082, (v) => v); // keep DATE columns as YYYY-MM-DD strings

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
export const pool = new pg.Pool({
  connectionString: url,
  ssl: local ? false : { rejectUnauthorized: false },
  max: 10,
});

export const q = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
export const all = async (text, params) => (await pool.query(text, params)).rows;

export async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS app_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS waitlist (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT,
      business TEXT, source TEXT, created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id SERIAL PRIMARY KEY, owner_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free', plan_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS channels (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      type TEXT NOT NULL, name TEXT NOT NULL, config_enc TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      list TEXT NOT NULL, name TEXT, phone TEXT, email TEXT, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS contacts_ws_list ON contacts(workspace_id, list);

    CREATE TABLE IF NOT EXISTS automations (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL, time_hhmm TEXT NOT NULL, channel_ids INT[] NOT NULL DEFAULT '{}',
      audience_list TEXT, active BOOLEAN NOT NULL DEFAULT true, last_run_date DATE,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS queue_items (
      id SERIAL PRIMARY KEY, automation_id INT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      text TEXT NOT NULL, link TEXT, image_url TEXT, used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      text TEXT NOT NULL, link TEXT, image_url TEXT, channel_ids INT[] NOT NULL,
      audience_list TEXT, status TEXT NOT NULL DEFAULT 'scheduled', run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      source TEXT NOT NULL DEFAULT 'dashboard', created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS posts_due ON posts(status, run_at);

    CREATE TABLE IF NOT EXISTS deliveries (
      id SERIAL PRIMARY KEY, post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      channel_id INT, channel_name TEXT, status TEXT NOT NULL DEFAULT 'pending', detail TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      prefix TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT now(),
      last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      plan TEXT NOT NULL, order_id TEXT UNIQUE NOT NULL, payment_id TEXT, amount INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created', created_at TIMESTAMPTZ DEFAULT now()
    );

    ALTER TABLE posts ADD COLUMN IF NOT EXISTS video_url TEXT;
    ALTER TABLE queue_items ADD COLUMN IF NOT EXISTS video_url TEXT;

    CREATE TABLE IF NOT EXISTS links (
      code TEXT PRIMARY KEY, workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      post_id INT REFERENCES posts(id) ON DELETE CASCADE, channel_type TEXT, url TEXT NOT NULL,
      clicks INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS clicks (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL REFERENCES links(code) ON DELETE CASCADE, at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS clicks_code_at ON clicks(code, at);

    CREATE TABLE IF NOT EXISTS ai_usage (
      workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, month TEXT NOT NULL,
      posts INT NOT NULL DEFAULT 0, PRIMARY KEY (workspace_id, month)
    );

    CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY, admin_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);
}
