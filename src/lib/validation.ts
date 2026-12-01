import { z } from "zod";
import { normalizeTzPhone } from "@/lib/format";

// Messages are translation keys ("v.*"); forms translate them for display.
export const uuid = z.uuid({ message: "v.invalid" });
export const text = (min = 1, max = 200) =>
  z.string({ message: "v.required" }).min(min, { message: "v.required" }).max(max, { message: "v.tooLong" });
export const optText = (max = 300) => z.string().max(max, { message: "v.tooLong" }).optional();
export const dateStr = z.string({ message: "v.required" }).regex(/^\d{4}-\d{2}-\d{2}$/, { message: "v.date" });
export const optDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: "v.date" }).optional();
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

