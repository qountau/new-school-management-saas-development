"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, failed, parseForm, safe } from "@/lib/actions";
import { onlinePaymentsEnabled, onlinePaymentsPilotAllows } from "@/lib/flags";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { text, uuid } from "@/lib/validation";
import { normalizeToE164 } from "@/lib/phone";
import { appOrigin, getGatewaySecrets, toAzamPayConfig } from "@/lib/payments/gateway";
import { isMnoProvider, toAzamPayPhone, type MnoProvider } from "@/lib/payments/azampay/config";
import {
  mnoCheckout,
  transactionStatus,
  AzamPayError,
  mapAzamPayStatus,
  extractAmount,
  extractReference,
} from "@/lib/payments/azampay/client";

const paymentsGate = (ctx: { schoolId: string }) =>
  onlinePaymentsEnabled() && onlinePaymentsPilotAllows(ctx.schoolId);
const disabled = (): ActionState => ({ ok: false, messageKey: "err.paymentsDisabled", ts: Date.now() });

/**
 * Amount validation: TZS has no sub-unit denominations in practice.
 * We accept only whole-number amounts to prevent rounding mismatches
 * between the stored order amount and the amount sent to AzamPay.
 *
 * If a school ever needs fractional TZS (e.g., 25000.50), the entire
 * pipeline (order → checkout → settlement) must handle it consistently.
 * Until then, rejecting fractional amounts is the safest policy.
 */
const amountSchema = z.coerce.number({ message: "v.amount" }).positive({ message: "v.amount" })
  .refine((v) => Number.isInteger(v), { message: "v.amount" });

const createSchema = z.object({
  student_id: uuid,
  invoice_id: uuid.optional().or(z.literal("").transform(() => undefined)),
  amount: amountSchema,
  buyer_name: z.string().trim().max(160).optional(),
  buyer_phone: z.string().trim().max(32),
  buyer_email: z.string().trim().max(200).optional(),
  provider: z.string().trim(),
});


/**
 * Create an online payment order and initiate AzamPay MNO checkout.
 * The payer's phone receives a USSD/app prompt to approve the payment.
 */
export async function createOnlineOrderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    if (!paymentsGate(ctx)) return disabled();
    const p = parseForm(createSchema, fd);
    if (!p.ok) return p.state;

    // Validate provider
    if (!isMnoProvider(p.data.provider)) {
      return { ok: false, messageKey: "err.gateway", ts: Date.now() };
    }
    const provider: MnoProvider = p.data.provider;

    // Phone is required for MNO
    const buyerPhone = normalizeToE164(p.data.buyer_phone);
    if (!buyerPhone) return failed("v.phone");
    const buyerEmail = p.data.buyer_email || null;

    // Check gateway is configured BEFORE creating the order
    const secrets = await getGatewaySecrets(ctx.schoolId);
    if (!secrets?.is_active) {
      return { ok: false, messageKey: "err.gatewayNotConfigured", ts: Date.now() };
    }

    // Create the order row through the balance-checking definer function.
    // Amount is already validated as an integer by amountSchema, so toFixed(2)
    // will always produce e.g. "25000.00" — no rounding risk.
    const created = await withUser(ctx.userId, (db) =>
      db.query<{ r: { order_id: string; public_token: string } }>(
        "select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) as r",
        [ctx.schoolId, p.data.student_id, p.data.invoice_id ?? null, p.data.amount.toFixed(2),
         p.data.buyer_name ?? null, buyerPhone, buyerEmail],
      ),
    );
    const orderId = created.rows[0]?.r?.order_id;
    if (!orderId) return failed("err.generic");

    // Fetch order details
    const order = await withUser(ctx.userId, (db) =>
      one<{ order_id: string; public_token: string; amount: string; currency: string; buyer_name: string | null }>(
        db,
        "select order_id, public_token, amount::text as amount, currency, buyer_name from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, orderId],
      ),
    );
    if (!order) return failed("err.generic");

    // Initiate AzamPay MNO checkout.
    // Amount is integer TZS (validated above), so Math.round is a no-op but
    // kept as a safety net. The stored amount and sent amount are identical.
    try {
      const res = await mnoCheckout(toAzamPayConfig(secrets), {
        accountNumber: toAzamPayPhone(buyerPhone),
        amount: Math.round(parseFloat(order.amount)),
        currency: order.currency.trim(),
        provider,
        externalId: order.order_id,
        additionalProperties: { school_id: ctx.schoolId },
      });

      // Store the MNO provider name in gateway_reference (used as bankName for status lookups)
      // and the AzamPay transactionId in gateway_transid (used as pgReferenceId for status lookups).
      await withUser(ctx.userId, (db) =>
        db.query("select public.gateway_order_attach_checkout($1,$2,$3,$4,$5)",
          [ctx.schoolId, order.order_id, null, provider, res.transactionId ?? null]),
      );
    } catch (e) {
      console.error("[payments] azampay mno-checkout failed", (e as AzamPayError).code ?? "no-code");
      return { ok: false, messageKey: "err.gateway", ts: Date.now() };
    }

    redirect(`/finance/payments/online/${orderId}`);
  });
}

/**
 * Re-send MNO prompt for an existing order.
 * SAFE: AzamPay de-duplicates by externalId, so re-sending the same
 * externalId does NOT create a duplicate charge.
 */
export async function sendUssdPromptAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    if (!paymentsGate(ctx)) return disabled();
    const p = parseForm(z.object({ order_id: text(3, 40), phone: z.string().trim().min(9).max(32) }), fd);
    if (!p.ok) return p.state;
    const phone = normalizeToE164(p.data.phone);
    if (!phone) return failed("v.phone");

    const order = await withUser(ctx.userId, (db) =>
      one<{ order_id: string; amount: string; currency: string; status: string; gateway_reference: string | null }>(
        db,
        "select order_id, amount::text as amount, currency, status, gateway_reference from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, p.data.order_id],
      ),
    );
    if (!order) return failed("err.forbidden");
    if (order.status !== "pending" && order.status !== "processing") return failed("err.generic");

    const secrets = await getGatewaySecrets(ctx.schoolId);
    if (!secrets?.is_active) return failed("err.gatewayNotConfigured");

    // Determine the provider from the stored gateway_reference
    const provider = order.gateway_reference;
    if (!provider || !isMnoProvider(provider)) {
      return { ok: false, messageKey: "err.gateway", ts: Date.now() };
    }

    try {
      // Re-send with the same externalId — AzamPay de-duplicates
      await mnoCheckout(toAzamPayConfig(secrets), {
        accountNumber: toAzamPayPhone(phone),
        amount: Math.round(parseFloat(order.amount)),
        currency: order.currency.trim(),
        provider,
        externalId: order.order_id, // same externalId = no duplicate charge
      });
    } catch (e) {
      console.error("[payments] azampay mno-push failed", (e as AzamPayError).code ?? "no-code");
      return { ok: false, messageKey: "err.gateway", ts: Date.now() };
    }

    revalidatePath(`/finance/payments/online/${order.order_id}`);
    return done("msg.saved");
  });
}

/**
 * Manually sync the order status from AzamPay.
 * Queries the transaction status API and settles if paid.
 *
 * IMPORTANT: pgReferenceId must be the AzamPay transactionId (returned by
 * checkout and stored in gateway_transid), NOT our internal order_id.
 * Falls back to order_id only if the checkout response did not return one.
 */
export async function syncOrderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    if (!paymentsGate(ctx)) return disabled();
    const p = parseForm(z.object({ order_id: text(3, 40) }), fd);
    if (!p.ok) return p.state;

    // Fetch gateway_transid (AzamPay's transactionId) for status lookups
    const order = await withUser(ctx.userId, (db) =>
      one<{
        order_id: string; amount: string; currency: string; status: string;
        gateway_reference: string | null; gateway_transid: string | null;
      }>(
        db,
        "select order_id, amount::text as amount, currency, status, gateway_reference, gateway_transid from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, p.data.order_id],
      ),
    );
    if (!order) return failed("err.forbidden");

    // Already settled — no need to check
    if (order.status === "paid" || order.status === "cancelled" || order.status === "expired") {
      return done("msg.saved");
    }

    const secrets = await getGatewaySecrets(ctx.schoolId);
    if (!secrets?.is_active) return failed("err.gatewayNotConfigured");

    // The MNO provider name is stored in gateway_reference
    const providerName = order.gateway_reference || "Azampesa";

    // CRITICAL FIX: Use gateway_transid (AzamPay's transactionId) as pgReferenceId.
    // Fall back to order_id only if checkout did not return a transactionId.
    const pgRef = order.gateway_transid || order.order_id;

    let statusResp;
    try {
      statusResp = await transactionStatus(toAzamPayConfig(secrets), {
        pgReferenceId: pgRef,
        bankName: providerName,
      });
    } catch (e) {
      console.error("[payments] azampay status-check failed", (e as AzamPayError).code ?? "no-code");
      return { ok: false, messageKey: "err.gateway", ts: Date.now() };
    }

    const rawStatus = statusResp.data?.[0]?.status ?? "unknown";
    const outcome = mapAzamPayStatus(rawStatus);

    if (outcome === "paid") {
      const amount = extractAmount(statusResp);
      const reference = extractReference(statusResp);
      const transId = statusResp.data?.[0]?.transactionId ?? null;
      await withUser(ctx.userId, (db) =>
        db.query("select public.sync_gateway_order($1,$2,'paid',$3,$4,$5,null,null)",
          [ctx.schoolId, order.order_id, reference, transId, amount]),
      );
    } else if (outcome === "failed") {
      const reference = extractReference(statusResp);
      const transId = statusResp.data?.[0]?.transactionId ?? null;
      await withUser(ctx.userId, (db) =>
        db.query("select public.sync_gateway_order($1,$2,'failed',$3,$4,null,null,$5)",
          [ctx.schoolId, order.order_id, reference, transId, statusResp.data?.[0]?.message ?? "gateway-reported"]),
      );
    } else {
      const reference = extractReference(statusResp);
      const transId = statusResp.data?.[0]?.transactionId ?? null;
      await withUser(ctx.userId, (db) =>
        db.query("select public.sync_gateway_order($1,$2,'processing',$3,$4,null,null,null)",
          [ctx.schoolId, order.order_id, reference, transId]),
      );
    }

    revalidatePath(`/finance/payments/online/${order.order_id}`);
    return done("msg.saved");
  });
}

/**
 * Cancel an order locally.
 *
 * IMPORTANT: AzamPay does NOT provide a cancellation API. We can only
 * mark the order as cancelled locally. If the payer approves the USSD
 * prompt after local cancellation, the webhook/status sync will detect
 * the payment and the order's status will NOT regress from cancelled
 * (sync_gateway_order only settles if status != 'paid').
 *
 * Any payment that arrives after local cancellation will be recorded
 * as an unmatched payment for manual reconciliation.
 */
export async function cancelOnlineOrderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    if (!paymentsGate(ctx)) return disabled();
    const p = parseForm(z.object({ order_id: text(3, 40), reason: z.string().trim().min(3).max(300).optional() }), fd);
    if (!p.ok) return p.state;

    const order = await withUser(ctx.userId, (db) =>
      one<{ order_id: string; status: string }>(
        db,
        "select order_id, status from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, p.data.order_id],
      ),
    );
    if (!order) return failed("err.forbidden");
    if (order.status !== "pending" && order.status !== "processing") return failed("err.generic");

    // Local cancellation only — AzamPay has no cancel API.
    await withUser(ctx.userId, (db) =>
      db.query("select public.sync_gateway_order($1,$2,'cancelled',null,null,null,null,$3)",
        [ctx.schoolId, order.order_id, p.data.reason ?? "staff-cancelled"]),
    );

    revalidatePath(`/finance/payments/online/${order.order_id}`);
    return done("msg.saved");
  });
}
