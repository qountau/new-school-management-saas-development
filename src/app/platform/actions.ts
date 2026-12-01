"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import { pool } from "@/db";
import { one, withUser } from "@/lib/db";
import { createUser, OWNER_SETUP_MINUTES, requestPasswordReset } from "@/lib/auth";
import { sendSetupLinkSms } from "@/lib/sms/dispatch";
import { normalizeToE164 } from "@/lib/phone";
import { requirePlatformAdmin } from "@/lib/context";
import { slugify } from "@/lib/format";
import { appOrigin } from "@/lib/payments/gateway";
import { UUID_RE, type PlatformResult } from "@/lib/platform";
import { platformSchool } from "@/dal/platform";

const ok = (message: string, extra: { link?: string } = {}): PlatformResult => ({ ok: true, message, ts: Date.now(), ...extra });
const fail = (message: string): PlatformResult => ({ ok: false, message, ts: Date.now() });

function formObject(fd: FormData) {
  const o: Record<string, string | undefined> = {};
  for (const [k, v] of fd.entries()) {
    if (typeof v !== "string" || k.startsWith("$ACTION")) continue;
    o[k] = v.trim() === "" ? undefined : v.trim();
  }
  return o;
}
const firstIssue = (e: z.ZodError) => e.issues[0]?.message ?? "Please check the form.";

/** Messages raised on purpose by our SQL functions are safe to show; everything else is generic. */
function dbMessage(e: unknown): PlatformResult {
  unstable_rethrow(e);
  const err = e as { code?: string; message?: string };
  if (["22023", "55000", "P0002"].includes(err.code ?? "") && !/violates|constraint/i.test(err.message ?? "")) return fail(err.message ?? "Request refused.");
  if (err.code === "42501") return fail("You do not have permission to do that.");
  if (err.code === "23505") return fail("That value is already in use.");
  console.error("[platform] unexpected error", err.code ?? "no-code");
  return fail("Something went wrong. Nothing was changed.");
}

// ---- create a school together with its owner account -----------------------------------------------
const createSchema = z.object({
  owner_name: z.string().min(2, "Enter the owner's full name").max(120),
  owner_email: z.string().email("Enter a valid owner email"),
  owner_phone: z.string().max(30).optional(),
  name: z.string().min(2, "Enter the school name").max(200),
  slug: z.string().max(60).optional(),
  school_type: z.enum(["primary", "secondary", "combined"], { message: "Choose the school type" }),
  region: z.string().max(100).optional(),
  district: z.string().max(100).optional(),
  phone: z.string().max(30).optional(),
  email: z.string().email("The school email is not valid").optional(),
  plan: z.string().regex(/^[a-z_]{3,20}$/, "Choose a plan"),
  trial_days: z.coerce.number().int().min(1).max(365).default(30),
});

export async function createSchoolAction(_prev: PlatformResult, fd: FormData): Promise<PlatformResult> {
  const ctx = await requirePlatformAdmin();
  const p = createSchema.safeParse(formObject(fd));
  if (!p.success) return fail(firstIssue(p.error));
  const d = p.data;
  const email = d.owner_email.toLowerCase();
  const ownerPhone = d.owner_phone?.trim() ? normalizeToE164(d.owner_phone) : null;
  if (d.owner_phone?.trim() && !ownerPhone) return fail("Enter a valid owner phone number (e.g. 0712 345 678 or +255712345678).");
  const slug = d.slug ? slugify(d.slug) : slugify(d.name);
  try {
    const existing = await pool.query<{ id: string }>("select id from auth.users where lower(email) = $1", [email]);
    let ownerId: string | null = existing.rows[0]?.id ?? null;
    const isNew = ownerId === null;
    if (!ownerId) ownerId = await createUser({ email, password: randomBytes(24).toString("base64url"), fullName: d.owner_name });
    if (!ownerId) return fail("Could not create the owner account. Try again.");
    const owner: string = ownerId;
    if (ownerPhone) await pool.query("update public.profiles set phone = $1, updated_at = now() where id = $2", [ownerPhone, owner]);

    const schoolId = await withUser(ctx.userId, async (db) =>
      (await one<{ s: string }>(db, "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as s",
        [owner, d.name, slug, d.school_type, d.region ?? null, d.district ?? null, d.phone ?? null, d.email ?? null, d.plan, d.trial_days]))!.s);

    let link: string | undefined;
    if (isNew) {
      const token = await requestPasswordReset(email, OWNER_SETUP_MINUTES);
      if (token) link = `${await appOrigin()}/reset/${token}`;
      await withUser(ctx.userId, (db) => one(db, "select public.write_platform_audit('owner.account_created', $1, $2)", [schoolId, owner]));
    }
    let linkNote: string | undefined;
    if (isNew && link) {
      const sent = await sendSetupLinkSms(owner, link);
      if (sent.ok) {
        linkNote = " The link was also sent to the owner's phone by SMS.";
        await withUser(ctx.userId, (db) => one(db, "select public.write_platform_audit('owner.setup_link_sms_sent', $1, $2)", [schoolId, email]));
      } else if (ownerPhone) {
        linkNote = ` The SMS could not be sent (${sent.detail ?? "unknown error"}). Send the link below instead.`;
      }
    }
    revalidatePath("/platform", "layout");
    return ok(
      isNew
        ? `“${d.name}” is ready. Send the owner the one-time link below so they can choose a password (valid 72 hours).${linkNote ?? ""}`
        : `“${d.name}” is ready. ${email} already has an account and keeps using their current password.`,
      { link },
    );
  } catch (e) {
    return dbMessage(e);
  }
}

// ---- status / plan / plan payment -----------------------------------------------------------------
export async function changeStatusAction(_prev: PlatformResult, fd: FormData): Promise<PlatformResult> {
  const ctx = await requirePlatformAdmin();
  const p = z.object({ school_id: z.string().regex(UUID_RE), target: z.enum(["active", "suspended", "closed"]), reason: z.string().max(500).optional() }).safeParse(formObject(fd));
  if (!p.success) return fail("Invalid request.");
  try {
    const r = await withUser(ctx.userId, async (db) => (await one<{ r: { from: string; to: string } }>(db, "select public.platform_transition_school($1,$2,$3) as r", [p.data.school_id, p.data.target, p.data.reason ?? null]))!.r);
    revalidatePath("/platform", "layout");
    return ok(`School changed from ${r.from} to ${r.to}.`);
  } catch (e) { return dbMessage(e); }
}

export async function changePlanAction(_prev: PlatformResult, fd: FormData): Promise<PlatformResult> {
  const ctx = await requirePlatformAdmin();
  const p = z.object({ school_id: z.string().regex(UUID_RE), plan: z.string().regex(/^[a-z_]{3,20}$/), reason: z.string().min(5, "Enter a reason of at least 5 characters").max(300) }).safeParse(formObject(fd));
  if (!p.success) return fail(firstIssue(p.error));
  try {
    await withUser(ctx.userId, (db) => one(db, "select public.platform_set_school_plan($1,$2,$3)", [p.data.school_id, p.data.plan, p.data.reason]));
    revalidatePath("/platform", "layout");
    return ok("Plan changed. The subscription now renews one month from today.");
  } catch (e) { return dbMessage(e); }
}

export async function recordPlanPaymentAction(_prev: PlatformResult, fd: FormData): Promise<PlatformResult> {
  const ctx = await requirePlatformAdmin();
  const p = z.object({
    school_id: z.string().regex(UUID_RE), months: z.coerce.number().int().min(1).max(24),
    amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Enter the amount received, e.g. 25000"),
    method: z.enum(["bank_transfer", "mobile_money", "cheque", "cash"]), reference: z.string().max(60).optional(),
  }).safeParse(formObject(fd));
  if (!p.success) return fail(firstIssue(p.error));
  try {
    const to = await withUser(ctx.userId, async (db) => (await one<{ d: string }>(db, "select public.platform_record_plan_payment($1,$2,$3,$4,$5)::text as d", [p.data.school_id, p.data.months, p.data.amount, p.data.method, p.data.reference ?? null]))!.d);
    revalidatePath("/platform", "layout");
    return ok(`Payment recorded. The subscription is paid through ${to}.`);
  } catch (e) { return dbMessage(e); }
}

// ---- support: new one-time setup link for an owner ------------------------------------------------
export async function issueSetupLinkAction(_prev: PlatformResult, fd: FormData): Promise<PlatformResult> {
  const ctx = await requirePlatformAdmin();
  const p = z.object({ school_id: z.string().regex(UUID_RE), email: z.string().email() }).safeParse(formObject(fd));
  if (!p.success) return fail("Invalid request.");
  try {
    const school = await platformSchool(ctx, p.data.school_id);
    if (!school || !school.owners.some((o) => o.email?.toLowerCase() === p.data.email.toLowerCase())) return fail("That person is not an owner of this school.");
    const token = await requestPasswordReset(p.data.email, OWNER_SETUP_MINUTES);
    if (!token) return fail("No account found for that email.");
    const link = `${await appOrigin()}/reset/${token}`;
    const uid = (await pool.query<{ id: string }>("select id from auth.users where lower(email) = $1", [p.data.email.toLowerCase()])).rows[0]?.id;
    const sent = uid ? await sendSetupLinkSms(uid, link) : { ok: false as const, detail: "no account" };
    await withUser(ctx.userId, (db) => one(db, "select public.write_platform_audit('owner.setup_link_issued', $1, $2)", [p.data.school_id, p.data.email.toLowerCase()]));
    if (sent.ok) await withUser(ctx.userId, (db) => one(db, "select public.write_platform_audit('owner.setup_link_sms_sent', $1, $2)", [p.data.school_id, p.data.email.toLowerCase()]));
    return ok(`New one-time link created (valid 72 hours). Any older link stops working.${sent.ok ? " It was also sent to the owner's phone by SMS." : ""}`, { link });
  } catch (e) { return dbMessage(e); }
}
