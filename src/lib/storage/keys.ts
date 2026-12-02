// Pure helpers for private file storage (no server-only import so they can be unit-tested).
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const ALLOWED_MIME = ["application/pdf", "image/jpeg", "image/png"] as const;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export type UploadError = "type" | "size" | "name" | "hash";

/** Strips anything that is not a letter, number, dot, dash, underscore or space. Never returns an empty name. */
export function safeFileName(name: string): string {
  const cleaned = name.normalize("NFKD").replace(/[^\w.\- ]+/g, "_").replace(/\.{2,}/g, ".").replace(/^[. ]+/, "").trim().slice(0, 120);
  return cleaned || "file";
}

/** uploads/<schoolId>/<uuid>-<name>. The school id prefix is also enforced by a CHECK constraint in the database. */
export function buildObjectKey(schoolId: string, fileName: string, id: string = randomUUID()): string {
  return `uploads/${schoolId}/${id}-${safeFileName(fileName)}`;
}

export function isKeyForSchool(key: string, schoolId: string): boolean {
  return key.startsWith(`uploads/${schoolId}/`) && !key.includes("..") && key.length <= 400;
}

export function validateUpload(i: { name: string; mime: string; size: number; sha256: string }): UploadError | null {
  if (!i.name || i.name.length > 255) return "name";
  if (!(ALLOWED_MIME as readonly string[]).includes(i.mime)) return "type";
  if (!Number.isInteger(i.size) || i.size < 1 || i.size > MAX_FILE_BYTES) return "size";
  if (!/^[a-f0-9]{64}$/.test(i.sha256)) return "hash";
  return null;
}

export const sha256HexToBase64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");

// ---- upload intent: what the server agreed to, signed so the browser cannot change it afterwards -------------
export type UploadIntent = {
  reservationId?: string; key: string; schoolId: string; userId: string; studentId: string | null; docType: string | null;
  name: string; mime: string; size: number; sha256: string; exp: number; // exp = epoch seconds
};
const mac = (payload: string, secret: string) => createHmac("sha256", secret).update(`upload-intent:${payload}`).digest("base64url");

export function signIntent(intent: UploadIntent, secret: string): string {
  const payload = Buffer.from(JSON.stringify(intent)).toString("base64url");
  return `${payload}.${mac(payload, secret)}`;
}

export function verifyIntent(token: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): UploadIntent | null {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = Buffer.from(mac(payload, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const i = JSON.parse(Buffer.from(payload, "base64url").toString()) as UploadIntent;
    return typeof i.exp === "number" && i.exp >= nowSeconds ? i : null;
  } catch {
    return null;
  }
}
