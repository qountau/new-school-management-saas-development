import "server-only";
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { transactionStatus, AzamPayError } from "./azampay/client";
import type { AzamPayConfig } from "./azampay/config";
import {
  evaluateProviderStatus, redactProviderResponse,
  type ProviderVerdict,
} from "./platform-reconcile-core";

/**
 * THE one platform settlement implementation.  Used by:
 *   - the reconciliation cron   (src/app/api/cron/platform-sync/route.ts)
 *   - browser status polling    (src/app/api/payments/platform/poll-status/route.ts)
 *   - the provider webhook      (src/app/api/payments/platform/webhook/route.ts)
 *
 * Trust boundary (see docs/SECURITY-ROLLOUT.md):
 *   1. Ask the PROVIDER for the transaction status (never trust a caller).
 *   2. evaluateProviderStatus(): amount + currency + identifier must match the order.
 *   3. As `settlement_service` mint a single-use token bound to the order/domain.
 *   4. As the application role (platform-admin identity) consume it in
 *      settle_verified_platform_order().  Closed orders => unmatched_payments.
 */

export type PlatformOrderRef = {
  order_id: string;
  school_id: string;
  invoice_id: string;
  amount: string;
  currency: string;
  mno_provider: string | null;
  gateway_transid: string | null;
};

export type ReconcileResult =
  | { state: "settled" }
  | { state: "already_paid" }
  | { state: "needs_review"; reason: string }       // late payment / mismatch => unmatched_payments
  | { state: "failed"; message: string }
  | { state: "pending"; providerStatus: string }
  | { state: "error"; message: string };

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

export function platformProviderConfig(): AzamPayConfig | null {
  const cfg: AzamPayConfig = {
    environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
    appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "",
    clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
    apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
  };
  return cfg.clientId && cfg.clientSecret && cfg.apiKey ? cfg : null;
}

/** Run `fn` inside a transaction as the dedicated settlement_service role. */
export async function withSettlementRole<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role settlement_service");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function platformAdminId(client: Pick<PoolClient, "query">): Promise<string> {
  // Looked up BEFORE any role switch (settlement_service cannot read platform_admins).
  const r = await client.query<{ user_id: string }>("select user_id from public.platform_admins order by created_at limit 1");
  if (!r.rows[0]) throw new Error("No platform administrator is configured");
  return r.rows[0].user_id;
}

export async function recordUnmatched(order: PlatformOrderRef, v: Extract<ProviderVerdict, { kind: "paid_unverifiable" }>) {
  await withSettlementRole((c) =>
    c.query("select public.record_unmatched_payment('platform_subscription',$1,$2,$3,$4,$5,$6,$7,$8,$9)", [
      order.school_id, order.order_id, order.invoice_id,
      v.amount ?? order.amount, /^[A-Z]{3}$/.test(v.currency ?? "") ? v.currency : order.currency,
      v.transId, v.reference,
      v.reason === "amount-mismatch" || v.reason === "no-identifier" ? "amount_mismatch" : "currency_mismatch",
      "open",
    ]),
  );
}

/** Mint a token and consume it in ONE transaction. */
export async function settleVerifiedPlatformPayment(
  order: PlatformOrderRef, v: Extract<ProviderVerdict, { kind: "paid" }>,
): Promise<{ status: string; already_settled?: boolean; policy?: string; reason?: string }> {
  const appRole = process.env.DB_APP_ROLE ?? "authenticated";
  if (!ROLE.test(appRole)) throw new Error("DB_APP_ROLE is not a valid role name");

  const client = await pool.connect();
  try {
    await client.query("begin");
    const adminId = await platformAdminId(client);

    await client.query("set local role settlement_service");
    const token = (await client.query<{ token: string }>(
      "select public.issue_settlement_token($1,$2,$3,$4,$5,$6,$7) as token",
      [order.school_id, order.order_id, v.amount, v.currency, v.transId, v.reference, 'platform_subscription'],
    )).rows[0]?.token;
    if (!token) throw new Error("Settlement token was not issued");

    await client.query("reset role");
    await client.query(`set local role ${appRole}`);
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [adminId]);
    const res = (await client.query<{ r: { status: string } }>("select public.settle_verified_platform_order($1) as r", [token])).rows[0]?.r;
    await client.query("commit");
    return res ?? { status: "unknown" };
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function recordResult(orderId: string, outcome: "failed" | "pending" | "error" | "done", providerStatus: string | null, error?: string) {
  await withSettlementRole((c) =>
    c.query("select public.record_platform_reconcile_result($1,$2,$3,$4)", [orderId, outcome, providerStatus, error ?? null]),
  );
}

async function logEvent(orderId: string, kind: "webhook" | "sync" | "error", payload: unknown, result: string) {
  await pool.query(
    "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1,$2,$3,$4)",
    [orderId, kind, JSON.stringify(payload), result],
  ).catch(() => undefined);
}

/**
 * Check ONE order with the provider and drive it to the correct state.
 * Safe to call concurrently and repeatedly (idempotent in the database).
 */
export async function reconcilePlatformOrder(
  order: PlatformOrderRef, source: "cron" | "poll" | "webhook",
): Promise<ReconcileResult> {
  const cfg = platformProviderConfig();
  if (!cfg) return { state: "error", message: "Platform payment provider is not configured" };

  let resp;
  try {
    resp = await transactionStatus(cfg, {
      pgReferenceId: order.gateway_transid || order.order_id,
      bankName: order.mno_provider ?? "Azampesa",
    });
  } catch (e) {
    const message = e instanceof AzamPayError ? `${e.code || "provider-error"}` : "provider-unreachable";
    await recordResult(order.order_id, "error", null, message).catch(() => undefined);
    await logEvent(order.order_id, "error", { source, error: message }, "verify-failed");
    return { state: "error", message };
  }

  const verdict = evaluateProviderStatus(order, resp);
  await logEvent(order.order_id, source === "webhook" ? "webhook" : "sync",
    { source, provider: redactProviderResponse(resp) }, verdict.kind);

  switch (verdict.kind) {
    case "failed":
      await recordResult(order.order_id, "failed", verdict.message);
      return { state: "failed", message: verdict.message };
    case "pending":
      await recordResult(order.order_id, "pending", verdict.providerStatus);
      return { state: "pending", providerStatus: verdict.providerStatus };
    case "paid_unverifiable":
      await recordUnmatched(order, verdict);
      await recordResult(order.order_id, "done", "paid", `payment-needs-review:${verdict.reason}`);
      return { state: "needs_review", reason: verdict.reason };
    case "paid": {
      const r = await settleVerifiedPlatformPayment(order, verdict);
      if (r.status === "paid") return r.already_settled ? { state: "already_paid" } : { state: "settled" };
      // 'unmatched': closed order (late payment) or invoice no longer open -> staff review
      await recordResult(order.order_id, "done", "paid", `payment-needs-review:${r.reason ?? r.policy ?? "late"}`);
      return { state: "needs_review", reason: r.reason ?? r.policy ?? "late_after_closure" };
    }
  }
}
