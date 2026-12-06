import "server-only";
import { can, type SchoolCtx } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { need } from "./guard";

export async function reportsData(ctx: SchoolCtx, today: string) {
  need(ctx, "reports.view");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const enrolment = can(ctx, "students.view")
      ? await rows<{ name: string; total: number; female: number; male: number }>(db,
          `select c.name, count(*)::int as total, (count(*) filter (where st.gender = 'female'))::int as female, (count(*) filter (where st.gender = 'male'))::int as male
           from public.student_enrollments e join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
           join public.classes c on c.school_id = e.school_id and c.id = e.class_id join public.students st on st.school_id = e.school_id and st.id = e.student_id
           where e.school_id = $1 and e.status = 'enrolled' group by c.id order by c.level_order, c.name`, [s])
      : null;
    const attendance = can(ctx, "attendance.view")
      ? await rows<{ name: string; attended: number; total: number; absent: number }>(db,
          `select c.name, (count(*) filter (where r.status in ('present','late')))::int as attended, count(*)::int as total, (count(*) filter (where r.status = 'absent'))::int as absent
           from public.attendance_sessions a join public.attendance_records r on r.school_id = a.school_id and r.session_id = a.id
           join public.classes c on c.school_id = a.school_id and c.id = a.class_id
           where a.school_id = $1 and a.attendance_date >= ($2::date - 30) group by c.id order by c.level_order, c.name`, [s, today])
      : null;
    const finance = can(ctx, "finance.view")
      ? await rows<{ name: string; invoiced: string; collected: string; outstanding: string }>(db,
          `select c.name, coalesce(sum(b.amount_due), 0)::text as invoiced, coalesce(sum(b.paid_amount), 0)::text as collected, coalesce(sum(b.balance), 0)::text as outstanding
           from public.invoice_balances b join public.student_enrollments e on e.school_id = b.school_id and e.student_id = b.student_id and e.academic_year_id = b.academic_year_id and e.status = 'enrolled'
           join public.classes c on c.school_id = e.school_id and c.id = e.class_id where b.school_id = $1 and b.status = 'issued' group by c.id order by c.level_order, c.name`, [s])
      : null;
    return { enrolment, attendance, finance };
  });
}

export type ExportKind = "students" | "invoices" | "payments" | "balances";
export const EXPORTS: Record<ExportKind, { perm: string[]; headers: string[]; sql: string }> = {
  students: {
    perm: ["students.view"],
    headers: ["admission_number", "first_name", "middle_name", "last_name", "gender", "date_of_birth", "status", "class", "stream"],
    sql: `select s.admission_number, s.first_name, s.middle_name, s.last_name, s.gender, s.date_of_birth::text, s.status, c.name as class, st.name as stream
          from public.students s left join public.academic_years y on y.school_id = s.school_id and y.is_current
          left join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id and e.status = 'enrolled' and e.academic_year_id = y.id
          left join public.classes c on c.school_id = e.school_id and c.id = e.class_id left join public.streams st on st.school_id = e.school_id and st.id = e.stream_id
          where s.school_id = $1
            and s.id in (select public.export_visible_student_ids($1))
          order by s.admission_number`,
  },
  invoices: {
    perm: ["finance.view"],
    headers: ["invoice_number", "admission_number", "student", "issued_on", "due_on", "currency", "amount_due", "paid", "balance", "status"],
    sql: `select b.invoice_number, s.admission_number, s.first_name || ' ' || s.last_name as student, b.issued_on::text, b.due_on::text, b.currency, b.amount_due::text, b.paid_amount::text as paid, b.balance::text, b.payment_status as status
          from public.invoice_balances b join public.students s on s.school_id = b.school_id and s.id = b.student_id where b.school_id = $1 order by b.invoice_number`,
  },
  payments: {
    perm: ["finance.view"],
    headers: ["receipt_number", "admission_number", "student", "received_on", "method", "reference", "currency", "amount", "status"],
    sql: `select r.receipt_number, s.admission_number, s.first_name || ' ' || s.last_name as student, p.received_on::text, p.method, p.reference, p.currency, p.amount::text, p.status
          from public.payments p join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id join public.students s on s.school_id = p.school_id and s.id = p.student_id
          where p.school_id = $1 order by p.received_on, r.receipt_number`,
  },
  balances: {
    perm: ["finance.view"],
    headers: ["admission_number", "student", "open_invoices", "overdue", "balance"],
    sql: `select s.admission_number, s.first_name || ' ' || s.last_name as student, (count(*) filter (where b.balance > 0))::text as open_invoices,
                 coalesce(sum(b.balance) filter (where b.payment_status = 'overdue'), 0)::text as overdue, sum(b.balance)::text as balance
          from public.invoice_balances b join public.students s on s.school_id = b.school_id and s.id = b.student_id
          where b.school_id = $1 and b.status = 'issued' group by s.id having sum(b.balance) > 0 order by sum(b.balance) desc`,
  },
};

