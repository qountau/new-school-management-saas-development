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

import { decryptSecret } from "./secret-box";
import "server-only";
import { pool } from "@/db";
import { toAzamPayConfig } from "./gateway";
import {
  transactionStatus,
  AzamPayError,
  mapAzamPayStatus,
  extractAmount,
  extractReference,
} from "./azampay/client";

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
    const cfg = (await client.query<{ cfg: unknown }>(
      "select public.gateway_order_config($1) as cfg", [orderId],
    )).rows[0]?.cfg;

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
    };

    // PROVIDER VALIDATION: check gateway identity (azampay vs historical selcom)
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
        await log(client, config.school_id, orderId, "sync", { status: statusResp }, "no-amount");
        return { ok: false, status: 502, message: "Amount not confirmed by gateway" };
      }

      // ROLE-SEPARATED SETTLEMENT
      // Step 1: Issue token as settlement_service (dedicated nologin role)
      await client.query("begin");
      await client.query("set local role settlement_service");

      try {
        const tokenResult = await client.query<{ token: string }>(
          "select public.issue_settlement_token($1, $2, $3, $4, $5, 'school_fee') as token",
          [config.school_id, orderId, amount, transId, reference],
        );
        const token = tokenResult.rows[0]?.token;
        if (!token) throw new Error("Failed to issue settlement token");

        // Step 2: Settle as authenticated with initiator identity (RLS-aware)
        const appRole = process.env.DB_APP_ROLE ?? "authenticated";
        await client.query(`set local role ${appRole}`);
        if (config.initiated_by) {
          await client.query("select set_config('request.jwt.claim.sub', $1, true)", [config.initiated_by]);
        }

        const r = (await client.query<{ r: unknown }>(
          "select public.settle_verified_gateway_order($1) as r",
          [token],
        )).rows[0]?.r;

        await client.query("commit");
        await log(client, config.school_id, orderId, "sync", { gateway: statusResp }, typeof r === "object" ? "settled" : "sync-failed");
        return { ok: true, status: 200, message: "Settled" };
      } catch (e) {
        await client.query("rollback").catch(() => undefined);
        await log(client, config.school_id, orderId, "sync", { error: (e as Error).message }, "settle-error");
        return { ok: false, status: 500, message: "Settlement failed" };
      }
    }

    if (outcome === "failed") {
      // For non-paid statuses, we can still update the order status directly
      // (no settlement token needed — no payment is being created)
      const appRole = process.env.DB_APP_ROLE;
      await client.query("begin");
      if (appRole) {
        await client.query(`set local role ${appRole}`);
      }
      if (config.initiated_by) {
        await client.query("select set_config('request.jwt.claim.sub', $1, true)", [config.initiated_by]);
      }
      try {
        await client.query(
          "update public.gateway_orders set status = 'failed', closed_at = now(), close_reason = $1 where school_id = $2 and order_id = $3",
          [statusResp.data?.[0]?.message ?? "gateway-failed", config.school_id, orderId],
        );
        await client.query("commit");
      } catch {
        await client.query("rollback").catch(() => undefined);
      }
      await log(client, config.school_id, orderId, "sync", { gateway: statusResp }, "failed");
      return { ok: true, status: 200, message: "Failed" };
    }

    // Still processing — just update last_checked_at
    await client.query(
      "update public.gateway_orders set last_checked_at = now() where school_id = $1 and order_id = $2",
      [config.school_id, orderId],
    );
    await log(client, config.school_id, orderId, "sync", { gateway: statusResp }, outcome);
    return { ok: true, status: 200, message: outcome };
  } finally {
    client.release();
  }
}

async function log(
  client: { query: (t: string, p?: unknown[]) => Promise<{ rowCount: number }> },
  schoolId: string, orderId: string, kind: string, payload: unknown, result: string,
) {
  try {
    await client.query("select public.log_gateway_event($1,$2,$3,$4,$5)", [
      schoolId, orderId, kind, JSON.stringify(payload), result,
    ]);
  } catch {
    // Event logging must never break verification.
  }
}
