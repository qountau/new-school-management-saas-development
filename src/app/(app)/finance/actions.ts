"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { getT, requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { PAYMENT_METHODS } from "@/dal/finance";
import { todayIn } from "@/lib/format";
import { dateStr, money, optDate, optText, text, uuid } from "@/lib/validation";

const refresh = () => { revalidatePath("/finance", "layout"); revalidatePath("/dashboard"); };
// S2-054: "today" is the school's own date. The old constant added a flat 14 hours and then
// took the UTC date, which is right only for UTC+14 -- Dar es Salaam (UTC+3) got a window in
// which tomorrow was accepted by the form and refused by the database.
const paymentSchema = (tz: string) =>
  z.object({
    student_id: uuid,
    amount: money,
    method: z.enum(PAYMENT_METHODS, { message: "v.required" }),
    reference: z.string().min(2, { message: "v.required" }).max(100, { message: "v.tooLong" }).optional(),
    received_on: dateStr.refine((v) => v <= todayIn(tz), { message: "v.date" }),
    payer_name: optText(160),
    invoice_id: uuid.optional(),
    idempotency_key: z.string({ message: "v.required" }).min(8, { message: "v.required" }).max(100),
    backdate_reason: optText(300),
  });

const expenseSchema = (tz: string) =>
  z.object({
    category_id: uuid,
    description: text(2, 300),
    vendor: optText(160),
    amount: money,
    incurred_on: dateStr.refine((v) => v <= todayIn(tz), { message: "v.date" }),
    backdate_reason: optText(300),
  });

/**
 * S2-054/055: the database is the authority on a money date. Map its 22023 refusals onto
 * the field that caused them, with a localised message, instead of leaking a database
 * sentence or collapsing every refusal into "Enter a valid date".
 */
function dateFieldError(e: unknown): "v.dateFuture" | "v.dateBeforeAccounting" | "v.lateReason" | "v.periodClosed" | null {
  if (!(e instanceof Error)) return null;
  if (/future date|cannot be dated in the future/i.test(e.message)) return "v.dateFuture";
  if (/accounting begins|accounting start/i.test(e.message)) return "v.dateBeforeAccounting";
  if (/period .* is closed|billing period .* is closed/i.test(e.message)) return "v.periodClosed";
  if (/needs a reason for the late entry/i.test(e.message)) return "v.lateReason";
  return null;
}

export async function createCategoryAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ name: text(2, 80), code: optText(20) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("insert into public.fee_categories (school_id, name, code) values ($1,$2,$3)", [ctx.schoolId, p.data.name, p.data.code ?? null]));
    refresh();
    return done("msg.saved");
  });
}

export async function createStructureAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ name: text(2, 120), academic_year_id: uuid, class_id: uuid.optional() }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("insert into public.fee_structures (school_id, academic_year_id, class_id, name, currency) values ($1,$2,$3,$4,$5)",
      [ctx.schoolId, p.data.academic_year_id, p.data.class_id ?? null, p.data.name, ctx.settings.currency]));
    refresh();
    return done("msg.saved");
  });
}

export async function addFeeItemAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ fee_structure_id: uuid, fee_category_id: uuid, term_id: uuid.optional(), amount: money }), fd);
    if (!p.ok) return p.state;
    const d = p.data;
    await withUser(ctx.userId, async (db) => {
      const n = await one<{ n: number }>(db, "select count(*)::int as n from public.invoices where school_id = $1 and fee_structure_id = $2 and status = 'issued'", [ctx.schoolId, d.fee_structure_id]);
      if ((n?.n ?? 0) > 0) throw Object.assign(new Error("Invoices were already generated from this structure. Create a new structure instead of changing amounts."), { code: "22023" });
      await db.query("insert into public.fee_items (school_id, fee_structure_id, fee_category_id, term_id, amount) values ($1,$2,$3,$4,$5)", [ctx.schoolId, d.fee_structure_id, d.fee_category_id, d.term_id ?? null, d.amount]);
    });
    refresh();
    return done("msg.saved");
  });
}

export async function generateInvoicesAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ fee_structure_id: uuid, term_id: uuid.optional(), due_on: optDate }), fd);
    if (!p.ok) return p.state;
    const r = await withUser(ctx.userId, (db) => one<{ n: number }>(db, "select public.generate_invoices($1,$2,$3,null,$4) as n", [ctx.schoolId, p.data.fee_structure_id, p.data.term_id ?? null, p.data.due_on ?? null]));
    refresh();
    const t = await getT();
    const n = r?.n ?? 0;
    return { ok: true, message: n > 0 ? t("fin.invoicesGenerated", { n }) : t("fin.noNewInvoices"), ts: Date.now() };
  });
}

export async function recordPaymentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    const p = parseForm(paymentSchema(ctx.settings.timezone), fd);
    if (!p.ok) return p.state;
    const d = p.data;
    if (d.method !== "cash" && !d.reference) return { ok: false, errors: { reference: "v.required" }, messageKey: "err.fixFields", ts: Date.now() };
    const late = !d.backdate_reason || d.backdate_reason.length === 0;
    const result = await withUser<{ id: string } | null>(ctx.userId, async (db) => {
      // S2-055: the reason travels on this transaction only (the same connection the RPC
      // runs on), because `record_payment` deliberately keeps a single nine-argument
      // signature (S2-049). A late entry without it is refused by the database.
      if (!late) await db.query("select set_config('app.money_backdate_reason', $1, true)", [d.backdate_reason]);
      return one<{ id: string }>(db, "select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as id",
        [ctx.schoolId, d.student_id, d.amount, d.method, d.reference ?? null, d.received_on, d.payer_name ?? null, d.idempotency_key, d.invoice_id ?? null]);
    }).catch((e: unknown) => e as Error);
    if (result instanceof Error) {
      const field = dateFieldError(result);
      if (!field) throw result;
      // A missing reason belongs on the reason field; a bad date belongs on the date field.
      const name = field === "v.lateReason" ? "backdate_reason" : "received_on";
      return { ok: false, errors: { [name]: field }, messageKey: "err.fixFields", ts: Date.now() };
    }
    const row = result;
    refresh();
    redirect(`/finance/payments/${row!.id}`);
  });
}

export async function reversePaymentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.approve_refund");
    const p = parseForm(z.object({
      payment_id: uuid,
      kind: z.enum(["reversal", "refund"], { message: "v.required" }),
      reason: text(5, 300),
      // S2-053: a refund moves real money out, so the provider reference is required by
      // the database. The form asks for it rather than letting the operator hit a 22023
      // they cannot act on. A reversal (an entry made in error) needs none.
      provider_reference: z.string().trim().max(120).optional(),
    }), fd);
    if (!p.ok) return p.state;
    if (p.data.kind === "refund" && !p.data.provider_reference) {
      return { ok: false, errors: { provider_reference: "v.required" }, messageKey: "err.fixFields", ts: Date.now() };
    }
    await withUser(ctx.userId, (db) => db.query(
      "select public.reverse_payment($1,$2,$3,$4,$5)",
      [ctx.schoolId, p.data.payment_id, p.data.kind, p.data.reason, p.data.provider_reference ?? null]));
    refresh();
    return done("fin.reversed.done");
  });
}

const adjustSchema = z.object({
  invoice_id: uuid,
  kind: z.enum(["discount", "waiver", "penalty", "correction"], { message: "v.required" }),
  direction: z.enum(["decrease", "increase"]).optional(),
  amount: money,
  reason: text(5, 300),
});
export async function adjustInvoiceAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(adjustSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    const direction = d.kind === "penalty" ? "increase" : d.kind === "correction" ? (d.direction ?? "decrease") : "decrease";
    await withUser(ctx.userId, (db) => db.query("select public.adjust_invoice($1,$2,$3,$4,$5,$6)", [ctx.schoolId, d.invoice_id, d.kind, direction, d.amount, d.reason]));
    refresh();
    return done("msg.saved");
  });
}

export async function voidInvoiceAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ invoice_id: uuid, reason: text(5, 300) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.void_invoice($1,$2,$3)", [ctx.schoolId, p.data.invoice_id, p.data.reason]));
    refresh();
    return done("msg.saved");
  });
}

export async function createExpenseCategoryAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_expenses");
    const p = parseForm(z.object({ name: text(2, 80) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("insert into public.expense_categories (school_id, name) values ($1,$2)", [ctx.schoolId, p.data.name]));
    refresh();
    return done("msg.saved");
  });
}

export async function createExpenseAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_expenses");
    const p = parseForm(expenseSchema(ctx.settings.timezone), fd);
    if (!p.ok) return p.state;
    const d = p.data;
    // S2-054: the date is the accounting period, and the database is the authority on it.
    // Surface a refusal on the field instead of failing the whole action.
    const result = await withUser(ctx.userId, async (db) => {
      if (d.backdate_reason?.length) await db.query("select set_config('app.money_backdate_reason', $1, true)", [d.backdate_reason]);
      return db.query("insert into public.expenses (school_id, category_id, description, vendor, amount, currency, incurred_on) values ($1,$2,$3,$4,$5,$6,$7)",
        [ctx.schoolId, d.category_id, d.description, d.vendor ?? null, d.amount, ctx.settings.currency, d.incurred_on]);
    }).catch((e: unknown) => e);
    if (result instanceof Error) {
      const field = dateFieldError(result);
      if (!field) throw result;
      const name = field === "v.lateReason" ? "backdate_reason" : "incurred_on";
      return { ok: false, errors: { [name]: field }, messageKey: "err.fixFields", ts: Date.now() };
    }
    refresh();
    return done("msg.saved");
  });
}

// S2-069: approving, rejecting and voiding are one decision with one rule, so they share one
// action and the database's decide_expense arbitrates. The page gates the buttons; this gates
// the request, and the database refuses self-decisions either way.
export async function decideExpenseAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool(["finance.approve_expense", "finance.manage_expenses"]);
    const p = parseForm(z.object({ id: uuid, decision: z.enum(["approved", "rejected", "voided"]), note: text(0, 300).optional() }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.decide_expense($1,$2,$3)", [p.data.id, p.data.decision, p.data.note ?? null]));
    refresh();
    return done("msg.saved");
  });
}

export async function voidExpenseAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    // S2-069: voiding needs the approving permission now -- the recorder cannot erase their own
    // spending. The database enforces the same rule; this keeps the UI honest.
    const ctx = await requireSchool(["finance.approve_expense", "finance.manage_expenses"]);
    const p = parseForm(z.object({ id: uuid, reason: text(5, 300) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.void_expense($1,$2)", [p.data.id, p.data.reason]));
    refresh();
    return done("msg.saved");
  });
}


// S2-072: restructuring an approval is a correction, not a decision. It needs its own
// permission (the owner's), a written reason, and it is refused to whoever recorded the spend
// and to every closed month -- the database enforces all three; this action gates the request.
export async function voidApprovedExpenseAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.void_approved_expense");
    const p = parseForm(z.object({ id: uuid, reason: text(5, 300) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.void_approved_expense($1,$2)", [p.data.id, p.data.reason]));
    refresh();
    return done("fin.expenseVoided");
  });
}

export async function generateTermInvoicesAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ term_id: uuid }), fd);
    if (!p.ok) return p.state;
    const r = await withUser(ctx.userId, (db) => one<{ n: number }>(db, "select public.generate_term_invoices($1,$2) as n", [ctx.schoolId, p.data.term_id]));
    refresh();
    const t = await getT();
    const n = r?.n ?? 0;
    return { ok: true, message: n > 0 ? t("fin.invoicesGenerated", { n }) : t("fin.noNewInvoices"), ts: Date.now() };
  });
}

export async function saveInvoicingSettingsAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ due_days: z.coerce.number().int().min(0).max(120), auto: z.string().optional() }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => one(db, "select public.set_invoicing_settings($1,$2,$3)", [ctx.schoolId, p.data.auto === "on", p.data.due_days]));
    refresh();
    return { ok: true, message: (await getT())("fin.settingsSaved"), ts: Date.now() };
  });
}

export async function verifyPaymentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.approve_refund");
    const p = parseForm(z.object({ payment_id: uuid, note: optText(300) }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => one(db, "select public.verify_payment($1,$2,$3)", [ctx.schoolId, p.data.payment_id, p.data.note ?? null]));
    refresh();
    return { ok: true, message: (await getT())("fin.paymentVerified"), ts: Date.now() };
  });
}

// ---- financial periods (S2-056) -----------------------------------------------------------------

/** A closed month admits no new money. Closing needs finance.manage_fees; reopening needs
 *  finance.approve_refund, so the person who records the money is not the person who reopens. */
const periodSchema = z.object({
  period_year: z.coerce.number().int().min(2000).max(2100),
  period_month: z.coerce.number().int().min(1).max(12),
  reason: text(5, 300),
});

export async function closePeriodAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(periodSchema, fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.close_financial_period($1,$2,$3,$4)",
      [ctx.schoolId, p.data.period_year, p.data.period_month, p.data.reason]));
    refresh();
    return done("fin.periodClosed");
  });
}

export async function reopenPeriodAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.approve_refund");
    const p = parseForm(periodSchema, fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => db.query("select public.reopen_financial_period($1,$2,$3,$4)",
      [ctx.schoolId, p.data.period_year, p.data.period_month, p.data.reason]));
    refresh();
    return done("fin.periodReopened");
  });
}
