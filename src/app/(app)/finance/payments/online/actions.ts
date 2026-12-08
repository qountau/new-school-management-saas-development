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
  AzamPayError,
} from "@/lib/payments/azampay/client";
import { verifyAndSettleOrder } from "@/lib/payments/webhook";
import { toSafeWholeAmount } from "@/lib/fees/money";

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
const amountSchema = z.string({ message: "v.amount" }).trim()
  .regex(/^[1-9]\d{0,11}$/, { message: "v.amount" })
  .transform((value) => toSafeWholeAmount(value));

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
    const secrets = await getGatewaySecrets(ctx.userId, ctx.schoolId);
    if (!secrets?.is_active) {
      return { ok: false, messageKey: "err.gatewayNotConfigured", ts: Date.now() };
    }

    // Create the order row through the balance-checking definer function.
    // Amount is already validated as an integer by amountSchema, so toFixed(2)
    // will always produce e.g. "25000.00" — no rounding risk.
    const created = await withUser(ctx.userId, (db) =>
      db.query<{ r: { order_id: string; public_token: string; reused?: boolean; different_amount?: boolean; amount?: string } }>(
        "select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) as r",
        [ctx.schoolId, p.data.student_id, p.data.invoice_id ?? null, p.data.amount.toFixed(2),
         p.data.buyer_name ?? null, buyerPhone, buyerEmail],
      ),
    );
    const res = created.rows[0]?.r;
    const orderId = res?.order_id;
    if (!orderId) return failed("err.generic");
    // S2-C2-01: one live payment request per debt. The database hands back the request
    // that is already open rather than minting a competing one, so if it is for a
    // different amount this caller would otherwise be shown a link for money it did
    // not ask for. Refuse instead, and say which page to look at.
    if (res.reused && res.different_amount) return failed("err.gatewayOrderOpen");

    // Fetch order details
    const order = await withUser(ctx.userId, (db) =>
      one<{ order_id: string; public_token: string; amount: string; currency: string; buyer_name: string | null }>(
        db,
        "select order_id, public_token, amount::text as amount, currency, buyer_name from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, orderId],
      ),
    );
    if (!order) return failed("err.generic");

    // Initiate AzamPay MNO checkout. Convert the database NUMERIC string with
    // exact minor-unit parsing; rounding a financial value is forbidden.
    try {
      const res = await mnoCheckout(toAzamPayConfig(secrets), {
        accountNumber: toAzamPayPhone(buyerPhone),
        amount: toSafeWholeAmount(order.amount),
        currency: order.currency.trim(),
        provider,
        externalId: order.order_id,
        additionalProperties: { school_id: ctx.schoolId },
      });

      if (!res.success) {
        await withUser(ctx.userId, (db) => db.query(
          "select public.record_gateway_checkout_rejection($1,$2,$3)",
          [ctx.schoolId, order.order_id, res.message ?? "provider-rejected"],
        ));
        return { ok: false, messageKey: "err.gateway", ts: Date.now() };
      }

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

    const secrets = await getGatewaySecrets(ctx.userId, ctx.schoolId);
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
        amount: toSafeWholeAmount(order.amount),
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
 * Uses the TRUSTED SETTLEMENT path: verifyAndSettleOrder() independently
 * queries AzamPay, validates the transaction, and settles through the
 * one-time token mechanism.
 */
export async function syncOrderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("finance.record_payment");
    if (!paymentsGate(ctx)) return disabled();
    const p = parseForm(z.object({ order_id: text(3, 40) }), fd);
    if (!p.ok) return p.state;

    const order = await withUser(ctx.userId, (db) =>
      one<{ order_id: string; status: string; gateway_reference: string | null }>(
        db,
        "select order_id, status, gateway_reference from public.gateway_orders where school_id = $1 and order_id = $2",
        [ctx.schoolId, p.data.order_id],
      ),
    );
    if (!order) return failed("err.forbidden");

    // Only a settled order is final.  Cancelled/expired/failed orders are STILL
    // verified with the provider so that a late successful charge is detected and
    // routed to the unmatched-payments review queue (LATE_PAYMENT_POLICY).
    if (order.status === "paid") {
      return done("msg.saved");
    }

    const providerName = order.gateway_reference || "Azampesa";

    // TRUSTED SETTLEMENT: verifyAndSettleOrder queries AzamPay, validates
    // the transaction, issues a one-time token, and settles.
    const result = await verifyAndSettleOrder(order.order_id, providerName);
    if (!result.ok) {
      if (result.status === 502 || result.status === 500) {
        return { ok: false, messageKey: "err.gateway", ts: Date.now() };
      }
      // S2-062: 409 means the provider took money we have deliberately NOT credited — a
      // refund, or a charge still in the review queue. Telling the operator "saved" here
      // would make them believe the invoice was paid.
      if (result.status === 409) {
        return failed("err.heldForReview");
      }
      // Not yet paid (still processing) — that's fine
    }

    revalidatePath(`/finance/payments/online/${order.order_id}`);
    return done("msg.saved");
  });
}

/**
 * Cancel an order locally.
 *
 * AzamPay has NO cancellation API, so this only closes the order on our side.
 * LATE-PAYMENT POLICY (single rule, enforced in the database):
 *   If the payer still approves the USSD prompt afterwards, the successful
 *   charge is NOT settled against the invoice and NOT discarded.  It is recorded
 *   in unmatched_payments (status 'pending_review') and finance staff decide:
 *   applied (after recording the payment) / refund_required / dismissed.
 *   A trigger on gateway_orders makes cancelled -> paid impossible.
 * See docs/finance/LATE_PAYMENT_POLICY.md.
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

    // Local cancellation only — AzamPay has no cancel API.  Done through a permission-checked
    // SECURITY DEFINER function: the application role has no UPDATE on gateway_orders.
    await withUser(ctx.userId, (db) =>
      db.query("select public.cancel_gateway_order($1,$2,$3)", [ctx.schoolId, order.order_id, p.data.reason ?? null]),
    );

    revalidatePath(`/finance/payments/online/${order.order_id}`);
    return done("msg.saved");
  });
}
