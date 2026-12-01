// Server-side payment verification for AzamPay orders (server-only).
//
// IMPORTANT: AzamPay MNO checkout does NOT support webhook callbacks.
// Payment status must be verified by polling the transaction status API.
// This module provides the server-side verification logic that both the
// manual "sync" action and any future hosted-checkout callback will use.
//
// Rule: the order outcome is ALWAYS re-confirmed against AzamPay's own
// transaction-status API, and the amount must match our stored order,
// before sync_gateway_order() records anything.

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

/**
 * Independently verify and settle a gateway order by querying AzamPay's
 * transaction status API. Called by the staff "sync" action and by the
 * background status poller.
 *
 * @param orderId Our order reference (pay261130-xxxxxxxx)
 * @param provider The MNO provider used (e.g. "Airtel", "Tigo")
 */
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
      vendor_id: string | null; api_key: string | null; api_secret: string | null;
      webhook_secret: string | null; is_active: boolean | null;
      gateway_transid: string | null;
    };

    let apiKey = config.api_key, apiSecret = config.api_secret;
    try {
      apiKey = decryptSecret(apiKey);
      apiSecret = decryptSecret(apiSecret);
    } catch {
      return { ok: false, status: 500, message: "Gateway secret unreadable" };
    }

    if (!config.is_active || !config.vendor_id || !apiKey || !apiSecret) {
      return { ok: false, status: 503, message: "Gateway not configured" };
    }

    // Query AzamPay's transaction status API.
    // CRITICAL FIX: Use gateway_transid (AzamPay's own transactionId from checkout)
    // as pgReferenceId, NOT our internal orderId. Falls back to orderId only
    // if the checkout response did not return a transactionId.
    const pgRef = config.gateway_transid || orderId;
    const azConfig = toAzamPayConfig({ base_url: null, vendor_id: config.vendor_id, api_key: apiKey, api_secret: apiSecret });
    let statusResp;
    try {
      statusResp = await transactionStatus(azConfig, {
        pgReferenceId: pgRef,
        bankName: provider || "Azampesa",
      });
    } catch (e) {
      const azErr = e as AzamPayError;
      await log(client, config.school_id, orderId, "sync", {
        error: azErr.message, code: azErr.code,
      }, "verify-failed");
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
      const r = (await client.query<{ r: unknown }>(
        "select public.sync_gateway_order($1,$2,'paid',$3,$4,$5,null,null) as r",
        [config.school_id, orderId, reference, transId, amount],
      )).rows[0]?.r;
      await log(client, config.school_id, orderId, "sync", {
        gateway: statusResp,
      }, typeof r === "object" ? "settled" : "sync-failed");
      return { ok: true, status: 200, message: "Settled" };
    }

    if (outcome === "failed") {
      await client.query(
        "select public.sync_gateway_order($1,$2,'failed',$3,$4,null,null,$5)",
        [config.school_id, orderId, reference, transId, statusResp.data?.[0]?.message ?? null],
      );
      await log(client, config.school_id, orderId, "sync", { gateway: statusResp }, "failed");
      return { ok: true, status: 200, message: "Failed" };
    }

    // Still processing/unknown
    await client.query(
      "select public.sync_gateway_order($1,$2,'processing',$3,$4,null,null,null)",
      [config.school_id, orderId, reference, transId],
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
