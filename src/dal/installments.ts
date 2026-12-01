import "server-only";
import { type SchoolCtx } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { need } from "./guard";

export type InstallmentRow = {
  id: string; invoice_id: string; installment_number: number; due_on: string; amount: string;
  paid_towards: string; outstanding: string; state: "paid" | "overdue" | "partially_paid" | "upcoming";
  invoice_number: string; student_id: string; currency: string;
  invoice_total: string; invoice_paid: string; invoice_balance: string; unscheduled_adjustment: string;
  student_name: string;
};

export type PlanCandidate = { invoice_id: string; invoice_number: string; student_name: string; total_amount: string; balance: string; due_on: string | null };

/**
 * Installment schedules with payment allocation shown AGAINST THE PARENT INVOICE:
 * confirmed payments fill installments oldest-first (view public.installment_status);
 * anything beyond the scheduled total (late fees, waivers) is `unscheduled_adjustment`.
 */
export async function installmentSchedules(ctx: SchoolCtx) {
  need(ctx, "finance.view");
  return withUser(ctx.userId, async (db) => {
    const schedules = await rows<InstallmentRow>(db,
      `select s.id, s.invoice_id, s.installment_number, s.due_on::text, s.amount::text, s.paid_towards::text,
              s.outstanding::text, s.state, s.invoice_number, s.student_id, s.currency,
              s.invoice_total::text, s.invoice_paid::text, s.invoice_balance::text, s.unscheduled_adjustment::text,
              st.first_name || ' ' || st.last_name as student_name
         from public.installment_status s
         join public.students st on st.school_id = s.school_id and st.id = s.student_id
        where s.school_id = $1
        order by s.invoice_number desc, s.installment_number
        limit 600`, [ctx.schoolId]);
    const candidates = await rows<PlanCandidate>(db,
      `select b.invoice_id, b.invoice_number, st.first_name || ' ' || st.last_name as student_name,
              b.total_amount::text, b.balance::text, b.due_on::text
         from public.invoice_balances b
         join public.students st on st.school_id = b.school_id and st.id = b.student_id
        where b.school_id = $1 and b.status = 'issued' and b.balance > 0
          and not exists (select 1 from public.installment_schedules i where i.school_id = b.school_id and i.invoice_id = b.invoice_id)
        order by b.due_on nulls last, b.invoice_number
        limit 300`, [ctx.schoolId]);
    return { schedules, candidates };
  });
}
