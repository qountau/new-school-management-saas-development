import { timingSafeEqual } from "node:crypto";

/** Constant-time check of an "Authorization: Bearer <secret>" header. Never throws on a length mismatch. */
export function bearerMatches(header: string | null, secret: string): boolean {
  const a = Buffer.from((header ?? "").trim());
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
