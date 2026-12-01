/**
 * AES-256-GCM box for gateway secrets stored in payment_gateways.
 * Ciphertext format: "enc:v1:<iv b64>:<tag b64>:<ciphertext b64>".
 * Anything without the enc:v1: prefix is treated as legacy plaintext so existing
 * rows keep working until `npm run secrets:reencrypt` migrates them.
 *
 * Key: env PAYMENT_SECRET_KEY = 32 bytes, base64 (e.g. `openssl rand -base64 32`).
 * This is an application-layer envelope; the database never sees the key.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

const PREFIX = "enc:v1:";

function key(): Buffer {
  const raw = process.env.PAYMENT_SECRET_KEY?.trim();
  if (!raw) throw new Error("PAYMENT_SECRET_KEY is not set (32 bytes, base64). See .env.example.");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("PAYMENT_SECRET_KEY must decode to exactly 32 bytes (base64).");
  return k;
}

export function encryptionAvailable(): boolean {
  try { key(); return true; } catch { return false; }
}

export function encryptSecret(plain: string): string {
  if (plain.startsWith(PREFIX)) return plain; // already encrypted
  const k = key();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecret(stored: string | null): string | null {
  if (stored == null) return null;
  if (!stored.startsWith(PREFIX)) return stored; // legacy plaintext
  const [ivB64, tagB64, ctB64] = stored.slice(PREFIX.length).split(":");
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("Corrupt encrypted secret (bad format)");
  const k = key();
  const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}

/** Constant-time check used by the re-encrypt script to verify before writing back. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
