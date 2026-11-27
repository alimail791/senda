import crypto from "node:crypto";
import { one, q } from "./db.js";

let KEY;

// Channel credentials are encrypted at rest with AES-256-GCM.
// Set ENCRYPTION_KEY (64 hex chars) in production; otherwise a key is generated once and kept in the database.
export async function initCrypto() {
  const env = process.env.ENCRYPTION_KEY;
  if (env && /^[0-9a-f]{64}$/i.test(env)) {
    KEY = Buffer.from(env, "hex");
    return;
  }
  let row = await one("SELECT value FROM app_secrets WHERE name='encryption_key'");
  if (!row) {
    const v = crypto.randomBytes(32).toString("hex");
    await q("INSERT INTO app_secrets(name, value) VALUES ('encryption_key', $1) ON CONFLICT (name) DO NOTHING", [v]);
    row = await one("SELECT value FROM app_secrets WHERE name='encryption_key'");
    console.warn("ENCRYPTION_KEY not set: generated one and stored it in the database.");
  }
  KEY = Buffer.from(row.value, "hex");
}

export function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

export function decrypt(str) {
  const [iv, tag, data] = str.split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString("utf8"));
}

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");
