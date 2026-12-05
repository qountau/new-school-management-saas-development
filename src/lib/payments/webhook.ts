// Server-side payment verification for AzamPay school-fee orders.
//
// TRUSTED SETTLEMENT BOUNDARY:
//   1. This module queries AzamPay's transaction status API.
//   2. It validates the transaction ID, status, amount, and currency.
//   3. It issues a one-time settlement token via issue_settlement_token().
//   4. It then calls settle_verified_gateway_order(token) which consumes
//      the token and invokes sync_gateway_order with verified values.
//
// Direct calls to sync_gateway_order from authenticated users are now
// revoked — settlement can only happen through this verified path.
//
// LATE-PAYMENT POLICY (docs/finance/LATE_PAYMENT_POLICY.md): a genuine successful
// charge that arrives after the order was cancelled / expired / failed is NEVER
// settled automatically and NEVER discarded.  settle_verified_gateway_order()
// records it in unmatched_payments (status 'pending_review') for finance staff.
// Amount or currency that the PROVIDER did not confirm identically is handled
// the same way.  A DB trigger guarantees a closed order can never become paid.

import { decryptSecret } from "./secret-box";
import "server-only";
import { pool } from "@/db";
import { withWorkerRole } from "@/lib/worker-db";
import { toAzamPayConfig } from "./gateway";
import {
  transactionStatus,
  AzamPayError,
  mapAzamPayStatus,
  extractAmount,
  extractReference,
} from "./azampay/client";

function sameAmount(a: string, b: string): boolean {
  const norm = (v: string) => {
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
    return m ? BigInt(m[1]) * BigInt(100) + BigInt(((m[2] ?? "") + "00").slice(0, 2)) : null;
  };
  const x = norm(a), y = norm(b);
  return x !== null && y !== null && x === y;
}

export const ORDER_ID_PATTERN = /^pay\d{6}-[0-9a-z]{4,16}$/;

export type VerifyResult = {
  ok: boolean;
  status: number;
  message: string;
};

export async function verifyAndSettleOrder(orderId: string, provider: string): Promise<VerifyResult> {
  if (!ORDER_ID_PATTERN.test(orderId)) {
    return { ok: false, status: 400, message: "Invalid order reference" };
  }

  const client = await pool.connect();
  try {
    // S2-012: the credential-bearing config must be read through the trusted
    // worker role. Called unqualified on a bare pool connection it was denied for
    // every caller (the runtime login is NOINHERIT), so verification never ran;
    // granting it to an application role instead would expose provider secrets.
    const cfg = (await withWorkerRole("settlement_service", async (db) =>
      (await db.query<{ cfg: unknown }>("select public.gateway_order_config($1) as cfg", [orderId])).rows[0]?.cfg,
    )) ?? null;

    if (typeof cfg !== "object" || cfg === null) {
      return { ok: false, status: 404, message: "Order not found" };
    }

    const config = cfg as {
      school_id: string; order_status: string; amount: string;
      pg_vendor_id: string | null; api_key: string | null; api_secret: string | null;
      webhook_secret: string | null; is_active: boolean | null;
      gateway_transid: string | null;
      gateway_provider: string | null;
      mno_provider: string | null;
      initiated_by: string | null;
      currency: string | null;
      invoice_id: string | null;
    };

    // PROVIDER VALIDATION: only AzamPay can be verified by the AzamPay client.
    // The guard stays generic on purpose -- it must reject ANY non-azampay identity
    // stored on an order, including a retired one, not just a named legacy provider.
    if (config.gateway_provider && config.gateway_provider !== "azampay") {
      return { ok: false, status: 409, message: `Order was placed via ${config.gateway_provider}, cannot verify with AzamPay` };
    }

    let apiKey = config.api_key, apiSecret = config.api_secret;
    try {
      apiKey = decryptSecret(apiKey);
      apiSecret = decryptSecret(apiSecret);
    } catch {
      return { ok: false, status: 500, message: "Gateway secret unreadable" };
    }

    if (!config.is_active || !config.pg_vendor_id || !apiKey || !apiSecret) {
      return { ok: false, status: 503, message: "Gateway not configured" };
    }

    // Use gateway_transid (AzamPay's transactionId) for status lookup
    const pgRef = config.gateway_transid || orderId;
    const azConfig = toAzamPayConfig({ base_url: null, vendor_id: config.pg_vendor_id, api_key: apiKey, api_secret: apiSecret });

    let statusResp;
    try {
      statusResp = await transactionStatus(azConfig, {
        pgReferenceId: pgRef,
        bankName: provider || "Azampesa",
      });
    } catch (e) {
      const azErr = e as AzamPayError;
      await log(client, config.school_id, orderId, "sync", { error: azErr.message, code: azErr.code }, "verify-failed");
      return { ok: false, status: 502, message: "Gateway verification failed" };
    }

    const outcome = mapAzamPayStatus(statusResp.data?.[0]?.status ?? "unknown");
    const amount = extractAmount(statusResp);
    const reference = extractReference(statusResp);
    const transId = statusResp.data?.[0]?.transactionId ?? null;

    if (outcome === "paid") {
      if (amount === null) {
        // Provider confirmed payment but amount is missing - record for staff review
        await client.query("begin");
        try {
          await client.query("set local role settlement_service");
          const rawProviderCurrency = (statusResp.data?.[0]?.currency ?? "").trim().toUpperCase();
          const providerCurrency = /^[A-Z]{3}$/.test(rawProviderCurrency) ? rawProviderCurrency : null;
          await client.query(
            "select public.record_unmatched_payment_evidence('school_fee',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            [
              config.school_id, orderId, config.invoice_id,
              config.amount, config.currency,
              null, providerCurrency,
              transId, reference, "amount_mismatch", config.order_status,
            ],
          );
          await client.query("commit");
          await log(client, config.school_id, orderId, "sync", { provider_status: outcome, has_transaction_id: Boolean(transId), has_reference: Boolean(reference) }, "unverified-amount");
          return { ok: true, status: 200, message: "Payment held for review (amount unverified)" };
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          await log(client, config.school_id, orderId, "sync", { error: (e as Error).message }, "unmatched-error");
          return { ok: false, status: 500, message: "Could not record payment for review" };
        }
      }

      // CURRENCY must be confirmed by the PROVIDER and equal the order's currency;
      // amount must equal the order amount.  Anything else is a real charge we
      // cannot settle blindly -> unmatched-payment review queue (never lost).
      const providerCurrency = (statusResp.data?.[0]?.currency ?? "").trim().toUpperCase();
      const orderCurrency = (config.currency ?? "").trim().toUpperCase();
      const amountOk = sameAmount(amount, config.amount);
      const currencyOk = providerCurrency !== "" && providerCurrency === orderCurrency;
      if (!amountOk || !currencyOk || !(transId || reference)) {
        await client.query("begin");
        try {
          await client.query("set local role settlement_service");
          await client.query(
            "select public.record_unmatched_payment_evidence('school_fee',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            [
              config.school_id, orderId, config.invoice_id,
              config.amount, orderCurrency,
              amount, /^[A-Z]{3}$/.test(providerCurrency) ? providerCurrency : null,
              transId, reference,
              amountOk && currencyOk ? "amount_mismatch" : amountOk ? "currency_mismatch" : "amount_mismatch",
              config.order_status,
            ],
          );
          await client.query("commit");
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          await log(client, config.school_id, orderId, "sync", { error: (e as Error).message }, "unmatched-error");
          return { ok: false, status: 500, message: "Could not record payment for review" };
        }
        await log(client, config.school_id, orderId, "sync", { amount, providerCurrency }, "needs-review");
        return { ok: true, status: 200, message: "Payment held for review" };
      }

      // ROLE-SEPARATED SETTLEMENT
      // Step 1: Issue token as settlement_service (dedicated nologin role)
      const appRole = process.env.DB_APP_ROLE ?? "authenticated";
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(appRole)) {
        return { ok: false, status: 500, message: "Invalid application role configuration" };
      }
      await client.query("begin");
      try {
        await client.query("set local role settlement_service");
        const tokenResult = await client.query<{ token: string }>(
          "select public.issue_settlement_token($1, $2, $3, $4, $5, $6, $7) as token",
          [config.school_id, orderId, config.amount, providerCurrency, transId, reference, 'school_fee'],
        );
        const token = tokenResult.rows[0]?.token;
        if (!token) throw new Error("Failed to issue settlement token");

        // Step 2: Settle as the application role with the initiator identity (RLS-aware)
        await client.query("reset role");
        await client.query(`set local role ${appRole}`);
        if (config.initiated_by) {
          await client.query("select set_config('request.jwt.claim.sub', $1, true)", [config.initiated_by]);
        }
        const r = (await client.query<{ r: { status?: string } }>(
          "select public.settle_verified_gateway_order($1) as r",
          [token],
        )).rows[0]?.r;
        await client.query("commit");

        // S2-007: the money for this order was already refunded to the payer. Never
        // report success — finance would believe the invoice was credited.
        if (r?.status === "rejected") {
          await log(client, config.school_id, orderId, "error", { reason: "payment_refunded" }, "rejected_after_refund");
          return { ok: false, status: 409, message: "This payment was refunded; it cannot be settled again" };
        }
        if (r?.status === "unmatched") {
          const rr = r as { order_status?: string; reason?: string };
          // S2-062: a charge still in the review queue must never be reported as settled.
          // Before this, a replay of a parked order answered {status:'paid', payment_id:null}
          // and this function said "Settled" -- so the school believed the invoice was
          // credited while the money was still waiting for a human.
          if (rr.reason === "awaiting_review") {
            await log(client, config.school_id, orderId, "sync", { reason: rr.reason }, "unmatched-awaiting-review");
            return { ok: false, status: 409, message: "This charge is still held for review; it has not been credited" };
          }
          // S2-060: a verified charge that lands in a CLOSED month is parked, and the caller
          // must say so — the money is real and finance has to look at it. Reporting
          // "Settled" here would tell the school the invoice was credited when it was not.
          if (rr.reason === "closed_period") {
            await log(client, config.school_id, orderId, "sync", { reason: rr.reason }, "unmatched-closed-period");
            return { ok: true, status: 200, message: "The month is closed; the payment is held for review" };
          }
          await log(client, config.school_id, orderId, "sync", { order_status: rr.order_status }, "unmatched-late-payment");
          return { ok: true, status: 200, message: "Late payment held for staff review" };
        }
        await log(client, config.school_id, orderId, "sync", { amount, currency: providerCurrency }, "settled");
        return { ok: true, status: 200, message: "Settled" };
      } catch (e) {
        await client.query("rollback").catch(() => undefined);
        await log(client, config.school_id, orderId, "sync", { error: (e as Error).message }, "settle-error");
        return { ok: false, status: 500, message: "Settlement failed" };
      }
    }

    if (outcome === "failed") {
      // Non-payment state transitions still pass through a narrow, role-gated
      // function. Application users have no direct UPDATE on gateway_orders.
      await recordVerificationResult(
        client, config.school_id, orderId, "failed",
        statusResp.data?.[0]?.status ?? null,
        statusResp.data?.[0]?.message ?? "gateway-failed",
      );
      return { ok: true, status: 200, message: "Failed" };
    }

    // Still processing: update only the check timestamp, through the same
    // settlement-service boundary (never a table-owner write).
    await recordVerificationResult(
      client, config.school_id, orderId, "pending",
      statusResp.data?.[0]?.status ?? outcome,
    );
    return { ok: true, status: 200, message: outcome };
  } finally {
    client.release();
  }
}

async function recordVerificationResult(
  client: { query: (t: string, p?: unknown[]) => Promise<unknown> },
  schoolId: string,
  orderId: string,
  outcome: "failed" | "pending",
  providerStatus: string | null,
  error: string | null = null,
) {
  await client.query("begin");
  try {
    await client.query("set local role settlement_service");
    await client.query(
      "select public.record_gateway_verification_result($1,$2,$3,$4,$5)",
      [schoolId, orderId, outcome, providerStatus, error],
    );
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  }
}

async function log(
  client: { query: (t: string, p?: unknown[]) => Promise<{ rowCount: number }> },
  schoolId: string, orderId: string, kind: string, payload: unknown, result: string,
) {
  try {
    // S2-012: log_gateway_event has no school check of its own, so it stays a
    // service-boundary function (never granted to an application role). Audit
    // logging must never break verification, hence the swallow.
    await withWorkerRole("settlement_service", (db) =>
      db.query("select public.log_gateway_event($1,$2,$3,$4,$5)", [
        schoolId, orderId, kind, JSON.stringify(payload), result,
      ]),
    );
  } catch {
    // Event logging must never break verification.
  }
}
