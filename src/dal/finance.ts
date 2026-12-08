import "server-only";
import { type SchoolCtx } from "@/lib/context";
import { likePattern, one, rows, withUser } from "@/lib/db";
import { PAGE_SIZE } from "@/lib/validation";
import { isUuid, need } from "./guard";

export const PAYMENT_METHODS = ["cash", "bank_transfer", "mobile_money", "cheque"] as const;
export const PAY_STATUSES = ["unpaid", "partially_paid", "paid", "overdue", "void"] as const;

export type FinanceOverview = {
  invoiced: string; collected: string; outstanding: string; overdue: string; overdue_count: number;
  today: string; month: string; reversed: string; refunded: string; expenses_month: string;
};

export async function financeOverview(ctx: SchoolCtx, today: string) {
  need(ctx, "finance.view");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const year = await one<{ id: string | null }>(db, "select id from public.academic_years where school_id = $1 and is_current", [s]);
    const inv = await one<Omit<FinanceOverview, "today" | "month" | "reversed" | "refunded" | "expenses_month">>(db,
      `select coalesce(sum(amount_due) filter (where status = 'issued'), 0)::text as invoiced,
              coalesce(sum(paid_amount) filter (where status = 'issued'), 0)::text as collected,
              coalesce(sum(balance) filter (where status = 'issued'), 0)::text as outstanding,
              coalesce(sum(balance) filter (where payment_status = 'overdue'), 0)::text as overdue,
              (count(*) filter (where payment_status = 'overdue'))::int as overdue_count
       from public.invoice_balances where school_id = $1 and ($2::uuid is null or academic_year_id = $2::uuid)`, [s, year?.id ?? null]);
    const pay = await one<{ today: string; month: string; reversed: string; refunded: string }>(db,
      `select coalesce(sum(p.amount) filter (where p.status = 'confirmed' and p.received_on = $2::date), 0)::text as today,
              coalesce(sum(p.amount) filter (where p.status = 'confirmed' and date_trunc('month', p.received_on) = date_trunc('month', $2::date)), 0)::text as month,
              coalesce(sum(p.amount) filter (where p.status = 'reversed'), 0)::text as reversed,
              coalesce(sum(p.amount) filter (where r.kind = 'refund'), 0)::text as refunded
       from public.payments p left join public.payment_reversals r on r.school_id = p.school_id and r.payment_id = p.id where p.school_id = $1`, [s, today]);
    // S2-072: S2-069 replaced the 'recorded' status with 'pending'/'approved'. 'approved' is
    // the only status that counts as spending, so this filter must say so; 'recorded' can no
    // longer match any row and the dashboard silently reported zero for every school.
    const exp = await one<{ n: string }>(db,
      "select coalesce(sum(amount), 0)::text as n from public.expenses where school_id = $1 and status = 'approved' and date_trunc('month', incurred_on) = date_trunc('month', $2::date)", [s, today]);
    const monthly = await rows<{ m: string; total: string }>(db,
      `select to_char(date_trunc('month', received_on), 'YYYY-MM') as m, sum(amount)::text as total from public.payments
       where school_id = $1 and status = 'confirmed' and received_on >= date_trunc('month', $2::date) - interval '5 months' group by 1 order by 1`, [s, today]);
    const recent = await rows<{ payment_id: string; receipt_number: string; amount: string; method: string; first_name: string; last_name: string; received_on: string; status: string }>(db,
      `select p.id as payment_id, r.receipt_number, p.amount::text, p.method, s.first_name, s.last_name, p.received_on, p.status
       from public.payments p join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id
       join public.students s on s.school_id = p.school_id and s.id = p.student_id
       where p.school_id = $1 order by p.created_at desc limit 6`, [s]);
    const overview: FinanceOverview = {
      ...(inv ?? { invoiced: "0", collected: "0", outstanding: "0", overdue: "0", overdue_count: 0 }),
      today: pay?.today ?? "0", month: pay?.month ?? "0", reversed: pay?.reversed ?? "0", refunded: pay?.refunded ?? "0", expenses_month: exp?.n ?? "0",
    };
    return { overview, monthly, recent, hasYear: !!year?.id };
  });
}

export type InvoiceRow = {
  invoice_id: string; invoice_number: string; student_id: string; first_name: string; last_name: string; admission_number: string;
  issued_on: string; due_on: string | null; amount_due: string; paid_amount: string; balance: string; payment_status: string; currency: string;
};
const INV_SORTS: Record<string, string> = { number: "b.invoice_number", student: "lower(s.last_name), lower(s.first_name)", due: "b.due_on nulls last", balance: "b.balance", status: "b.payment_status" };

export async function listInvoices(ctx: SchoolCtx, f: { q?: string; status?: string; sort?: string; dir?: string; page: number }) {
  need(ctx, "finance.view");
  const where = ["b.school_id = $1"];
  const params: unknown[] = [ctx.schoolId];
  if (f.q) {
    params.push(likePattern(f.q));
    where.push(`(b.invoice_number || ' ' || s.first_name || ' ' || s.last_name || ' ' || s.admission_number) ilike $${params.length}`);
  }
  if (f.status && (PAY_STATUSES as readonly string[]).includes(f.status)) {
    params.push(f.status);
    where.push(`b.payment_status = $${params.length}`);
  }
  const order = `${INV_SORTS[f.sort ?? "due"] ?? INV_SORTS.due}${f.dir === "desc" ? " desc" : ""}`;
  const from = "from public.invoice_balances b join public.students s on s.school_id = b.school_id and s.id = b.student_id";
  return withUser(ctx.userId, async (db) => ({
    total: (await one<{ n: number }>(db, `select count(*)::int as n ${from} where ${where.join(" and ")}`, params))?.n ?? 0,
    list: await rows<InvoiceRow>(db,
      `select b.invoice_id, b.invoice_number, b.student_id, s.first_name, s.last_name, s.admission_number, b.issued_on, b.due_on,
              b.amount_due::text, b.paid_amount::text, b.balance::text, b.payment_status, b.currency
       ${from} where ${where.join(" and ")} order by ${order}, b.invoice_id limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params),
  }));
}

export async function invoiceDetail(ctx: SchoolCtx, id: string) {
  if (!isUuid(id)) return null;
  return withUser(ctx.userId, async (db) => {
    // S2-C1-01: whether this invoice can be voided is a property of its payment HISTORY,
    // not of its balance. `paid_amount` counts confirmed payments only, so an invoice that
    // was paid in full and then refunded reads paid_amount = 0 while void_invoice still
    // refuses it — the page rendered a Void button that could only fail. The predicate now
    // travels WITH the row, so the button and the function answer the same question.
    const head = await one<InvoiceRow & { status: string; notes: string | null; void_reason: string | null; total_amount: string; adjustments_increase: string; adjustments_decrease: string; has_payment_history: boolean }>(db,
      `select b.invoice_id, b.invoice_number, b.student_id, s.first_name, s.last_name, s.admission_number, b.issued_on, b.due_on,
              b.amount_due::text, b.paid_amount::text, b.balance::text, b.payment_status, b.currency, b.status, i.notes, i.void_reason,
              b.total_amount::text, b.adjustments_increase::text, b.adjustments_decrease::text,
              exists (select 1 from public.payment_allocations pa
                       where pa.school_id = b.school_id and pa.invoice_id = b.invoice_id) as has_payment_history
       from public.invoice_balances b join public.invoices i on i.school_id = b.school_id and i.id = b.invoice_id
       join public.students s on s.school_id = b.school_id and s.id = b.student_id where b.school_id = $1 and b.invoice_id = $2`, [ctx.schoolId, id]);
    if (!head) return null;
    const items = await rows<{ description: string; amount: string }>(db, "select description, amount::text from public.invoice_items where school_id = $1 and invoice_id = $2 order by description", [ctx.schoolId, id]);
    const adjustments = await rows<{ kind: string; direction: string; amount: string; reason: string; created_at: Date }>(db, "select kind, direction, amount::text, reason, created_at from public.financial_adjustments where school_id = $1 and invoice_id = $2 order by created_at", [ctx.schoolId, id]);
    const payments = await rows<{ payment_id: string; receipt_number: string; amount: string; status: string; received_on: string; method: string }>(db,
      `select pa.payment_id, r.receipt_number, pa.amount::text, p.status, p.received_on, p.method from public.payment_allocations pa
       join public.payments p on p.school_id = pa.school_id and p.id = pa.payment_id
       join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id where pa.school_id = $1 and pa.invoice_id = $2 order by p.received_on`, [ctx.schoolId, id]);
    return { head, items, adjustments, payments };
  });
}

export async function listBalances(ctx: SchoolCtx, f: { q?: string; page: number }) {
  need(ctx, "finance.view");
  const params: unknown[] = [ctx.schoolId];
  let extra = "";
  if (f.q) {
    params.push(likePattern(f.q));
    extra = `and (s.first_name || ' ' || s.last_name || ' ' || s.admission_number) ilike $2`;
  }
  const grouped = `
    from public.invoice_balances b join public.students s on s.school_id = b.school_id and s.id = b.student_id
    where b.school_id = $1 and b.status = 'issued' ${extra} group by s.id having sum(b.balance) > 0`;
  return withUser(ctx.userId, async (db) => ({
    total: (await one<{ n: number }>(db, `select count(*)::int as n from (select s.id ${grouped}) x`, params))?.n ?? 0,
    totalOutstanding: (await one<{ n: string }>(db, `select coalesce(sum(t.bal), 0)::text as n from (select sum(b.balance) as bal ${grouped}) t`, params))?.n ?? "0",
    list: await rows<{ student_id: string; first_name: string; last_name: string; admission_number: string; balance: string; overdue: string; open_invoices: number; phone: string | null; class_name: string | null }>(db,
      `select s.id as student_id, s.first_name, s.last_name, s.admission_number, sum(b.balance)::text as balance,
              coalesce(sum(b.balance) filter (where b.payment_status = 'overdue'), 0)::text as overdue,
              (count(*) filter (where b.balance > 0))::int as open_invoices,
              (select g.phone from public.student_guardians sg join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
                where sg.school_id = s.school_id and sg.student_id = s.id order by sg.is_primary desc limit 1) as phone,
              (select c.name from public.student_enrollments e join public.classes c on c.school_id = e.school_id and c.id = e.class_id
                where e.school_id = s.school_id and e.student_id = s.id and e.status = 'enrolled' limit 1) as class_name
       ${grouped} order by sum(b.balance) desc, s.id limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params),
  }));
}


/** S2-056: the months this school has closed. Read-only; closing happens through the RPCs. */
export async function listClosedPeriods(ctx: SchoolCtx, limit = 6) {
  need(ctx, "finance.view");
  return withUser(ctx.userId, (db) => rows<{ period_year: number; period_month: number; status: string; closed_reason: string | null }>(db,
    `select period_year, period_month, status, closed_reason from public.financial_periods
      where school_id = $1 order by period_year desc, period_month desc limit ${Number(limit)}`, [ctx.schoolId]));
}

export async function listPayments(ctx: SchoolCtx, f: { q?: string; method?: string; status?: string; page: number }) {
  need(ctx, ["finance.view", "finance.record_payment"]);
  const where = ["p.school_id = $1"];
  const params: unknown[] = [ctx.schoolId];
  if (f.q) {
    params.push(likePattern(f.q));
    where.push(`(r.receipt_number || ' ' || s.first_name || ' ' || s.last_name || ' ' || s.admission_number || ' ' || coalesce(p.reference, '')) ilike $${params.length}`);
  }
  if (f.method && (PAYMENT_METHODS as readonly string[]).includes(f.method)) { params.push(f.method); where.push(`p.method = $${params.length}`); }
  if (f.status === "confirmed" || f.status === "reversed") { params.push(f.status); where.push(`p.status = $${params.length}`); }
  if (f.status === "unverified") where.push(`p.status = 'confirmed' and v.payment_id is null`);
  const from = `from public.payments p join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id
                join public.students s on s.school_id = p.school_id and s.id = p.student_id
                left join public.payment_verifications v on v.payment_id = p.id`;
  return withUser(ctx.userId, async (db) => ({
    total: (await one<{ n: number }>(db, `select count(*)::int as n ${from} where ${where.join(" and ")}`, params))?.n ?? 0,
    list: await rows<{ id: string; receipt_number: string; first_name: string; last_name: string; admission_number: string; amount: string; currency: string; method: string; reference: string | null; received_on: string; status: string; verified: boolean }>(db,
      `select p.id, r.receipt_number, s.first_name, s.last_name, s.admission_number, p.amount::text, p.currency, p.method, p.reference, p.received_on, p.status, (v.payment_id is not null) as verified
       ${from} where ${where.join(" and ")} order by p.received_on desc, p.created_at desc limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params),
  }));
}

export async function receiptData(ctx: SchoolCtx, paymentId: string) {
  if (!isUuid(paymentId)) return null;
  return withUser(ctx.userId, async (db) => {
    const p = await one<{
      id: string; amount: string; currency: string; method: string; reference: string | null; payer_name: string | null; received_on: string; status: string;
      receipt_number: string; issued_at: Date; first_name: string; middle_name: string | null; last_name: string; admission_number: string;
      reversal_reason: string | null; reversal_kind: string | null;
    }>(db,
      `select p.id, p.amount::text, p.currency, p.method, p.reference, p.payer_name, p.received_on, p.status, r.receipt_number, r.issued_at,
              s.first_name, s.middle_name, s.last_name, s.admission_number, rv.reason as reversal_reason, rv.kind as reversal_kind
       from public.payments p join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id
       join public.students s on s.school_id = p.school_id and s.id = p.student_id
       left join public.payment_reversals rv on rv.school_id = p.school_id and rv.payment_id = p.id
       where p.school_id = $1 and p.id = $2`, [ctx.schoolId, paymentId]);
    if (!p) return null;
    const allocations = await rows<{ invoice_number: string; amount: string }>(db,
      `select i.invoice_number, pa.amount::text from public.payment_allocations pa join public.invoices i on i.school_id = pa.school_id and i.id = pa.invoice_id
       where pa.school_id = $1 and pa.payment_id = $2 order by i.invoice_number`, [ctx.schoolId, paymentId]);
    const school = await one<{ name: string; address: string | null; phone: string | null; email: string | null; region: string | null }>(db,
      "select name, address, phone, email, region from public.schools where id = $1", [ctx.schoolId]);
    return { p, allocations, school };
  });
}

export async function feeSetup(ctx: SchoolCtx) {
  need(ctx, ["finance.view", "finance.manage_fees"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    return {
      categories: await rows<{ id: string; name: string; is_active: boolean }>(db, "select id, name, is_active from public.fee_categories where school_id = $1 order by lower(name)", [s]),
      structures: await rows<{ id: string; name: string; year_name: string; class_name: string | null; currency: string; is_active: boolean; total: string; item_count: number; invoice_count: number }>(db,
        `select fs.id, fs.name, y.name as year_name, c.name as class_name, fs.currency, fs.is_active,
                coalesce((select sum(amount) from public.fee_items fi where fi.school_id = fs.school_id and fi.fee_structure_id = fs.id and fi.term_id is null), 0)::text as total,
                (select count(*)::int from public.fee_items fi where fi.school_id = fs.school_id and fi.fee_structure_id = fs.id) as item_count,
                (select count(*)::int from public.invoices i where i.school_id = fs.school_id and i.fee_structure_id = fs.id and i.status = 'issued') as invoice_count
         from public.fee_structures fs join public.academic_years y on y.school_id = fs.school_id and y.id = fs.academic_year_id
         left join public.classes c on c.school_id = fs.school_id and c.id = fs.class_id where fs.school_id = $1 order by y.starts_on desc, fs.name`, [s]),
      items: await rows<{ id: string; fee_structure_id: string; category: string; term_name: string | null; amount: string }>(db,
        `select fi.id, fi.fee_structure_id, fc.name as category, t.name as term_name, fi.amount::text from public.fee_items fi
         join public.fee_categories fc on fc.school_id = fi.school_id and fc.id = fi.fee_category_id
         left join public.terms t on t.school_id = fi.school_id and t.id = fi.term_id where fi.school_id = $1 order by fc.name`, [s]),
      years: await rows<{ id: string; name: string }>(db, "select id, name from public.academic_years where school_id = $1 order by starts_on desc", [s]),
      terms: await rows<{ id: string; name: string; year_name: string }>(db, "select t.id, t.name, y.name as year_name from public.terms t join public.academic_years y on y.school_id = t.school_id and y.id = t.academic_year_id where t.school_id = $1 order by t.starts_on", [s]),
      classes: await rows<{ id: string; name: string }>(db, "select id, name from public.classes where school_id = $1 order by level_order, name", [s]),
    };
  });
}

export async function paymentFormData(ctx: SchoolCtx, studentId?: string) {
  need(ctx, "finance.record_payment");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const students = await rows<{ id: string; first_name: string; last_name: string; admission_number: string; balance: string }>(db,
      `select st.id, st.first_name, st.last_name, st.admission_number, coalesce(sum(b.balance) filter (where b.status = 'issued'), 0)::text as balance
       from public.students st left join public.invoice_balances b on b.school_id = st.school_id and b.student_id = st.id
       where st.school_id = $1 and st.status = 'active' group by st.id having coalesce(sum(b.balance) filter (where b.status = 'issued'), 0) > 0 or st.id = $2::uuid
       order by lower(st.last_name), lower(st.first_name) limit 500`, [s, isUuid(studentId) ? studentId : null]);
    const invoices = await rows<{ invoice_id: string; student_id: string; invoice_number: string; balance: string }>(db,
      "select invoice_id, student_id, invoice_number, balance::text from public.invoice_balances where school_id = $1 and status = 'issued' and balance > 0 order by due_on nulls last", [s]);
    return { students, invoices };
  });
}

export async function expenseData(ctx: SchoolCtx, page: number) {
  need(ctx, ["finance.view", "finance.manage_expenses"]);
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    return {
      categories: await rows<{ id: string; name: string }>(db, "select id, name from public.expense_categories where school_id = $1 order by lower(name)", [s]),
      total: (await one<{ n: number }>(db, "select count(*)::int as n from public.expenses where school_id = $1", [s]))?.n ?? 0,
      pending: (await one<{ n: number }>(db, "select count(*)::int as n from public.expenses where school_id = $1 and status = 'pending'", [s]))?.n ?? 0,
      // S2-072: a correction is only possible inside an open month, so the page needs to know
      // whether each row's month is closed before it offers the button.
      closedPeriods: await rows<{ period_year: number; period_month: number }>(db,
        "select period_year, period_month from public.financial_periods where school_id = $1 and status = 'closed'", [s]),
      list: await rows<{ id: string; description: string; vendor: string | null; amount: string; currency: string; incurred_on: string; status: string; category: string; recorded_by: string; recorder_name: string | null; rejection_reason: string | null; void_reason: string | null }>(db,
        `select e.id, e.description, e.vendor, e.amount::text, e.currency, e.incurred_on, e.status, c.name as category,
                e.recorded_by, p.full_name as recorder_name, e.rejection_reason, e.void_reason
           from public.expenses e
           join public.expense_categories c on c.school_id = e.school_id and c.id = e.category_id
           left join public.profiles p on p.id = e.recorded_by
          where e.school_id = $1
          order by (e.status = 'pending') desc, e.incurred_on desc, e.created_at desc limit ${PAGE_SIZE} offset ${(page - 1) * PAGE_SIZE}`, [s]),
    };
  });
}

export async function studentFinance(ctx: SchoolCtx, studentId: string) {
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const invoices = await rows<InvoiceRow>(db,
      `select b.invoice_id, b.invoice_number, b.student_id, '' as first_name, '' as last_name, '' as admission_number, b.issued_on, b.due_on,
              b.amount_due::text, b.paid_amount::text, b.balance::text, b.payment_status, b.currency
       from public.invoice_balances b where b.school_id = $1 and b.student_id = $2 order by b.issued_on desc`, [s, studentId]);
    const payments = await rows<{ id: string; receipt_number: string; amount: string; currency: string; method: string; received_on: string; status: string }>(db,
      `select p.id, r.receipt_number, p.amount::text, p.currency, p.method, p.received_on, p.status from public.payments p
       join public.receipts r on r.school_id = p.school_id and r.payment_id = p.id where p.school_id = $1 and p.student_id = $2 order by p.received_on desc, p.created_at desc`, [s, studentId]);
    return { invoices, payments };
  });
}


export async function invoicingSettings(ctx: SchoolCtx) {
  return withUser(ctx.userId, async (db) =>
    (await one<{ auto_invoicing: boolean; invoice_due_days: number }>(db, "select auto_invoicing, invoice_due_days from public.school_settings where school_id = $1", [ctx.schoolId]))
    ?? { auto_invoicing: true, invoice_due_days: 14 });
}

export async function paymentVerification(ctx: SchoolCtx, paymentId: string) {
  if (!isUuid(paymentId)) return null;
  return withUser(ctx.userId, (db) =>
    one<{ verified_at: Date; verified_by_name: string | null; note: string | null }>(db,
      `select v.verified_at, p.full_name as verified_by_name, v.note from public.payment_verifications v
       left join public.profiles p on p.id = v.verified_by where v.school_id = $1 and v.payment_id = $2`, [ctx.schoolId, paymentId]));
}
