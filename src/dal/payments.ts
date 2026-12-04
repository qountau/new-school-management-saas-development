import "server-only";
import { pool } from "@/db";
import { type SchoolCtx } from "@/lib/context";
import { likePattern, one, rows, withUser } from "@/lib/db";
import { PAGE_SIZE } from "@/lib/validation";
import { need } from "./guard";
import type { GatewayRow } from "@/lib/payments/gateway";

export const ORDER_STATUSES = ["pending", "processing", "paid", "failed", "cancelled", "expired", "refunded"] as const;

/** Gateway credentials for server-side use only — never pass to a page. */
export async function gatewayConfig(ctx: SchoolCtx): Promise<GatewayRow | null> {
  need(ctx, ["finance.record_payment"]);
  return withUser(ctx.userId, (db) => one<GatewayRow>(
    db, "select school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active from public.payment_gateways where school_id = $1", [ctx.schoolId]));
}

/** Masked view of the credentials for the settings page. */
export async function gatewaySettings(ctx: SchoolCtx) {
  need(ctx, "settings.manage");
  return withUser(ctx.userId, (db) => one<{
    base_url: string; vendor_id: string; api_key_masked: string; has_secret: boolean;
    webhook_secret_set: boolean; is_active: boolean; updated_at: Date;
  }>(db, `select base_url, vendor_id,
              left(api_key, 4) || '••••' || right(api_key, 2) as api_key_masked,
              true as has_secret, (webhook_secret is not null) as webhook_secret_set, is_active, updated_at
       from public.payment_gateways where school_id = $1`, [ctx.schoolId]));
}

export async function onlineFormData(ctx: SchoolCtx) {
  need(ctx, "finance.record_payment");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const students = await rows<{ id: string; first_name: string; last_name: string; admission_number: string; balance: string; phone: string | null; guardian_name: string | null }>(db,
      `select st.id, st.first_name, st.last_name, st.admission_number, coalesce(sum(b.balance) filter (where b.status = 'issued' and b.currency = $2), 0)::text as balance,
              (select g.phone from public.student_guardians sg join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
                where sg.school_id = st.school_id and sg.student_id = st.id order by sg.is_primary desc limit 1) as phone,
              (select g.full_name from public.student_guardians sg join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
                where sg.school_id = st.school_id and sg.student_id = st.id order by sg.is_primary desc limit 1) as guardian_name
       from public.students st left join public.invoice_balances b on b.school_id = st.school_id and b.student_id = st.id
       where st.school_id = $1 and st.status = 'active'
       group by st.id having coalesce(sum(b.balance) filter (where b.status = 'issued' and b.currency = $2), 0) > 0
       order by lower(st.last_name), lower(st.first_name) limit 500`, [s, ctx.settings.currency]);
    const invoices = await rows<{ invoice_id: string; student_id: string; invoice_number: string; balance: string }>(db,
      "select invoice_id, student_id, invoice_number, balance::text from public.invoice_balances where school_id = $1 and status = 'issued' and balance > 0 and currency = $2 order by due_on nulls last", [s, ctx.settings.currency]);
    return { students, invoices };
  });
}

export type OnlineOrderRow = {
  id: string; order_id: string; status: string; amount: string; currency: string; buyer_name: string | null; buyer_phone: string | null;
  first_name: string; last_name: string; admission_number: string; payment_url: string | null; payment_id: string | null;
  initiated_at: Date; initiated_by_name: string | null;
};

export async function listOnlineOrders(ctx: SchoolCtx, f: { q?: string; status?: string; page: number }) {
  need(ctx, ["finance.view", "finance.record_payment"]);
  const where = ["o.school_id = $1"];
  const params: unknown[] = [ctx.schoolId];
  if (f.q) {
    params.push(likePattern(f.q));
    where.push(`(o.order_id || ' ' || s.first_name || ' ' || s.last_name || ' ' || s.admission_number || ' ' || coalesce(o.buyer_phone, '') || ' ' || coalesce(o.buyer_name, '')) ilike $${params.length}`);
  }
  if (f.status && (ORDER_STATUSES as readonly string[]).includes(f.status)) {
    params.push(f.status);
    where.push(`o.status = $${params.length}`);
  }
  const from = `from public.gateway_orders o join public.students s on s.school_id = o.school_id and s.id = o.student_id
                left join public.profiles u on u.id = o.initiated_by`;
  return withUser(ctx.userId, async (db) => {
    const totals = await one<{ n: number; today: string; month: string }>(db,
      `select (count(*) filter (where o.status = 'paid'))::int as n,
              coalesce(sum(o.amount) filter (where o.status = 'paid' and o.settled_at::date = current_date), 0)::text as today,
              coalesce(sum(o.amount) filter (where o.status = 'paid' and date_trunc('month', o.settled_at) = date_trunc('month', current_date)), 0)::text as month
       ${from} where ${where.join(" and ")}`, params);
    const list = await rows<OnlineOrderRow>(db,
      `select o.id, o.order_id, o.status, o.amount::text, o.currency, o.buyer_name, o.buyer_phone,
              s.first_name, s.last_name, s.admission_number, o.payment_url, o.payment_id::text, o.initiated_at, u.full_name as initiated_by_name
       ${from} where ${where.join(" and ")} order by o.initiated_at desc, o.id limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}`, params);
    return { total: totals?.n ?? 0, today: totals?.today ?? "0", month: totals?.month ?? "0", list };
  });
}

export async function onlineOrderDetail(ctx: SchoolCtx, orderId: string) {
  need(ctx, ["finance.view", "finance.record_payment"]);
  if (!/^pay\d{6}-[0-9a-z]{4,16}$/.test(orderId)) return null;
  return withUser(ctx.userId, async (db) => {
    const order = await one<{
      id: string; order_id: string; public_token: string; status: string; amount: string; currency: string;
      buyer_name: string | null; buyer_phone: string | null; buyer_email: string | null;
      payment_url: string | null; gateway_reference: string | null; gateway_transid: string | null; payment_id: string | null;
      initiated_at: Date; initiated_by_name: string | null; last_checked_at: Date | null; settled_at: Date | null;
      closed_at: Date | null; close_reason: string | null;
      student_id: string; first_name: string; middle_name: string | null; last_name: string; admission_number: string;
      invoice_number: string | null; receipt_number: string | null;
    }>(db,
      `select o.id, o.order_id, o.public_token, o.status, o.amount::text, o.currency, o.buyer_name, o.buyer_phone, o.buyer_email,
              o.payment_url, o.gateway_reference, o.gateway_transid, o.payment_id::text, o.initiated_at, u.full_name as initiated_by_name,
              o.last_checked_at, o.settled_at, o.closed_at, o.close_reason,
              s.id as student_id, s.first_name, s.middle_name, s.last_name, s.admission_number,
              i.invoice_number, r.receipt_number
       from public.gateway_orders o
       join public.students s on s.school_id = o.school_id and s.id = o.student_id
       left join public.profiles u on u.id = o.initiated_by
       left join public.invoices i on i.school_id = o.school_id and i.id = o.invoice_id
       left join public.receipts r on r.school_id = o.school_id and r.payment_id = o.payment_id
       where o.school_id = $1 and o.order_id = $2`, [ctx.schoolId, orderId]);
    if (!order) return null;
    const events = await rows<{ id: number; kind: string; payload: Record<string, unknown>; result: string | null; created_at: Date }>(db,
      "select id, kind, payload, result, created_at from public.gateway_events where school_id = $1 and order_id = $2 order by id desc limit 50", [ctx.schoolId, order.order_id]);
    return { order, events };
  });
}

export type PublicOrder = {
  order_id: string; status: string; amount: string; currency: string; payment_url: string | null;
  created_at: string; buyer_name: string | null; school_name: string; student_name: string;
  invoice_number: string | null; receipt_number: string | null; received_on: string | null;
};

const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Public payment page data. The token itself is the capability.
 *
 * S2-012: this call previously ran unqualified on the pool, so it executed as the
 * runtime login — NOINHERIT, no grant on the function — and every parent link
 * returned 42501 instead of the page. It must NOT `set local role anon`: the
 * runtime login is not a member of `anon`, so that would fail with 42501 as well.
 * The migration grants EXECUTE to the login by name; the function itself exposes
 * only masked fields and the token is the capability, so this stays safe.
 */
export async function publicOrder(token: string): Promise<PublicOrder | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const client = await pool.connect();
  try {
    const r = await client.query<{ o: PublicOrder | null }>("select public.public_gateway_order($1) as o", [token]);
    return r.rows[0]?.o ?? null;
  } finally {
    client.release();
  }
}

/** Minimal status answer for the public polling endpoint. */
export async function publicOrderStatus(token: string): Promise<{ status: string; payment_url: string | null } | null> {
  const o = await publicOrder(token);
  return o ? { status: o.status, payment_url: o.payment_url } : null;
}
