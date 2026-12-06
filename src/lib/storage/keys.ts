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

/**
 * A storage key is a STRUCTURAL value, not free text: exactly `uploads/<uuid>/<name>`.
 *
 * Measured before this rule existed (Section 4): `verifyIntent` accepted every one of
 * `uploads/A/../A/x.pdf`, `uploads/A//x.pdf`, `uploads/A/./x.pdf`, `uploads/A/x.pdf `,
 * `uploads/A/%2e%2e/A/x.pdf` and a cross-school traversal, and FOUR of those also passed
 * `isKeyForSchool` because the only guard was `!key.includes("..")`. Two names for one
 * object must never both be authorised, and the boundary check must not be a string
 * prefix. An S3/R2 key is opaque, so `//` and `./` are distinct objects, not aliases.
 */
const NAME = "[A-Za-z0-9][A-Za-z0-9._ -]{0,179}";
const OBJECT_KEY = new RegExp(`^uploads/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/${NAME}$`);

/** Single path segment only: no empty segment, no `.`/`..`, no percent-encoding, no trailing space or dot. */
export function isWellFormedObjectKey(key: string): boolean {
  if (key.length > 400 || !OBJECT_KEY.test(key)) return false;
  if (key.includes("..") || key.includes("//") || key.includes("%")) return false;
  if (/[ .]$/.test(key)) return false;
  return true;
}

export function isKeyForSchool(key: string, schoolId: string): boolean {
  if (!isWellFormedObjectKey(key)) return false;
  return key.startsWith(`uploads/${schoolId}/`);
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

/**
 * The file-read decision, isolated so its matrix can be tested directly.
 *
 * Kept separate from the query on purpose: RLS hides most unauthorised rows before the
 * application ever sees them, so an end-to-end test cannot tell whether THIS rule or the
 * policy refused the request. Measured during Section 4: removing the rule left every
 * storage test green, which means those tests never covered it.
 *
 * The rule mirrors the policy exactly — permission OR an active relationship.
 */
export type FileReadFacts = {
  hasPermission: boolean; // what the caller's school context says
  rowPermission: boolean; // what the database says for the same user
  related: boolean; // active guardian link, or the student themselves
  keyForSchool: boolean; // object key belongs to the school that owns the row
};

export function mayReadFile(f: FileReadFacts): boolean {
  // Context and database must agree; a disagreement means stale or forged state.
  if (f.hasPermission !== f.rowPermission) return false;
  if (!f.keyForSchool) return false;
  return f.rowPermission || f.related;
}
