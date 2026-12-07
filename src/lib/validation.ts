import { z } from "zod";
import { normalizeTzPhone } from "@/lib/format";

// Messages are translation keys ("v.*"); forms translate them for display.
export const uuid = z.uuid({ message: "v.invalid" });
/**
 * Text with a length floor and ceiling. The floor counts the TRIMMED value (Section 6 finding
 * S6-03): previously `text()` accepted `"   "` for a required name, because `.min()` counted the
 * spaces. A student or staff member could be saved with a blank name that every list, report and
 * export then rendered as an empty cell — valid to the database, useless to a person.
 *
 * The value itself is not trimmed here; that would change what an existing form submits. Callers
 * that persist the value already trim, and the length the database measures is the same length
 * checked here.
 */
export const text = (min = 1, max = 200) =>
  z.string({ message: "v.required" })
    .max(max, { message: "v.tooLong" })
    .refine((v) => v.trim().length >= min, { message: "v.required" });
export const optText = (max = 300) => z.string().max(max, { message: "v.tooLong" }).optional();
/**
 * A real calendar date, as `YYYY-MM-DD` (Section 6 finding S6-02).
 *
 * The previous rule was a shape check — `/^\d{4}-\d{2}-\d{2}$/` — which accepts `2026-02-30`,
 * `2026-13-01` and `0000-01-01`. That matters because the date then reaches PostgreSQL, and a
 * `date` column rejects it with SQLSTATE 22008 (`date/time field value out of range`) — a code
 * `dbError()` does not map, so the user who typed 30 February got "Something went wrong" with no
 * indication which field was wrong, while a valid-looking form was silently discarded.
 *
 * Validating here turns that into the field-level `v.date` message every form already knows how to
 * show. The check is calendar-aware rather than a regex: round-trip through Date and compare, so
 * leap days are accepted (2028-02-29) and non-leap ones are not (2027-02-29).
 */
function isRealDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const dateShape = z.string({ message: "v.required" }).refine(isRealDate, { message: "v.date" });
export const dateStr = dateShape;
export const optDate = z.string().refine(isRealDate, { message: "v.date" }).optional();
export const email = z.string({ message: "v.required" }).max(200, { message: "v.tooLong" }).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, { message: "v.email" });
export const optEmail = z.string().max(200, { message: "v.tooLong" }).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, { message: "v.email" }).optional();

/** Money is kept as a decimal STRING end to end (never a float): "1500", "1500.50". */
export const money = z
  .string({ message: "v.required" })
  .transform((v) => v.replace(/[,\s]/g, ""))
  .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, { message: "v.amount" }))
  .refine((v) => Number(v) > 0, { message: "v.amount" });

export const optPhone = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v) return undefined;
    const n = normalizeTzPhone(v);
    if (!n) {
      ctx.addIssue({ code: "custom", message: "v.phone" });
      return z.NEVER;
    }
    return n;
  });

export const bool = z
  .enum(["on", "true", "false"])
  .optional()
  .transform((v) => v === "on" || v === "true");

export const page = (v: string | undefined): number => {
  const n = Number.parseInt(v ?? "1", 10);
  return Number.isFinite(n) && n > 0 && n < 100000 ? n : 1;
};
export const PAGE_SIZE = 20;

