"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { dateStr, uuid } from "@/lib/validation";

const refresh = () => revalidatePath("/finance", "layout");

/** Split an invoice into 2-24 installments that add up EXACTLY to the invoice total (enforced by the database). */
export async function createInstallmentPlanAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({
      invoice_id: uuid,
      count: z.coerce.number().int().min(2).max(24),
      first_due: dateStr,
      interval_days: z.coerce.number().int().min(1).max(366).default(30),
    }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => one(db, "select public.create_installment_plan($1,$2,$3,$4::date,$5) as n",
      [ctx.schoolId, p.data.invoice_id, p.data.count, p.data.first_due, p.data.interval_days]));
    refresh();
    return done("msg.saved");
  });
}

export async function cancelInstallmentPlanAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.manage_fees");
    const p = parseForm(z.object({ invoice_id: uuid }), fd);
    if (!p.ok) return p.state;
    await withUser(ctx.userId, (db) => one(db, "select public.cancel_installment_plan($1,$2) as n", [ctx.schoolId, p.data.invoice_id]));
    refresh();
    return done("msg.saved");
  });
}
