#!/usr/bin/env node
// Re-encrypt legacy plaintext payment gateway credentials (payment_gateways.api_key,
// api_secret, webhook_secret) with AES-256-GCM (same format as src/lib/payments/secret-box.ts).
// Usage:
//   node scripts/secrets-reencrypt.mjs           # dry run: prints what would change
//   node scripts/secrets-reencrypt.mjs --apply   # writes the encryption back (one transaction)
// Requires DATABASE_URL (direct connection preferred) and PAYMENT_SECRET_KEY.
import "dotenv/config";
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import pg from "pg";

const PREFIX = "enc:v1:";
const apply = process.argv.includes("--apply");
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL is required"); process.exit(1); }

function key() {
  const raw = process.env.PAYMENT_SECRET_KEY?.trim();
  if (!raw) throw new Error("PAYMENT_SECRET_KEY is required (32 bytes, base64)");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("PAYMENT_SECRET_KEY must decode to exactly 32 bytes (base64)");
  return k;
}
function encrypt(plain) {
  const k = key();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}
function decrypt(stored) {
  const body = stored.slice(PREFIX.length);
  const [ivB64, tagB64, ctB64] = body.split(":");
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("Corrupt encrypted secret (bad format)");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}
const same = (a, b) => Buffer.from(a).length === Buffer.from(b).length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const pool = new pg.Pool({ connectionString: url, max: 2 });
const cols = ["api_key", "api_secret", "webhook_secret"];
try {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query(
      "select school_id, api_key, api_secret, webhook_secret from public.payment_gateways order by school_id for update");
    let changed = 0;
    for (const r of rows) {
      const updates = {};
      for (const col of cols) {
        const value = r[col];
        if (value && !String(value).startsWith(PREFIX)) {
          const enc = encrypt(String(value));
          if (!same(decrypt(enc), String(value))) throw new Error(`Verification failed for ${col} of ${r.school_id}`);
          updates[col] = enc;
        }
      }
      const n = Object.keys(updates).length;
      if (n === 0) continue;
      changed += 1;
      console.log(`${apply ? "RE-ENCRYPT" : "DRY-RUN"} school=${r.school_id} columns=${Object.keys(updates).join(",")}`);
      if (apply) {
        await client.query(
          "update public.payment_gateways set api_key = $2, api_secret = $3, webhook_secret = $4, updated_at = now() where school_id = $1",
          [r.school_id, updates.api_key ?? r.api_key, updates.api_secret ?? r.api_secret, updates.webhook_secret ?? r.webhook_secret]);
      }
    }
    await client.query(apply ? "commit" : "rollback");
    console.log(`done: ${rows.length} gateway row(s) inspected, ${changed} ${apply ? "updated" : "would be updated"}`);
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
} finally {
  await pool.end();
}
