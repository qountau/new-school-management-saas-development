import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { transactionStatus, mapAzamPayStatus, extractAmount, extractReference } from "@/lib/payments/azampay/client";
import { AzamPayError } from "@/lib/payments/azampay/client";

export const dynamic = "force-dynamic";

/**
 * POST /api/payments/platform/poll-status
 *
 * Public polling endpoint for MNO payment status.
 * Uses the random `public_token` as a capability to prevent enumeration.
 */
export async function POST(req: NextRequest) {
  let body: { public_token?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { public_token } = body;
  if (!public_token || typeof public_token !== "string") {
    return NextResponse.json({ error: "public_token is required" }, { status: 400 });
  }

  // Validate token format (UUID without dashes)
  if (!/^[0-9a-f]{32}$/i.test(public_token)) {
    return NextResponse.json({ error: "Invalid token format" }, { status: 400 });
  }

  try {
    const order = (await pool.query<{
      order_id: string;
      school_id: string;
      invoice_id: string;
      amount: string;
      currency: string;
      mno_provider: string;
      status: string;
      gateway_transid: string | null;
      initiated_at: string;
    }>(
      `SELECT order_id, school_id, invoice_id, amount::text, currency, mno_provider, 
              status, gateway_transid, initiated_at::text
       FROM public.platform_checkout_orders
       WHERE public_token = $1`,
      [public_token]
    )).rows[0];

    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    if (order.status === "paid" || order.status === "failed" || order.status === "expired") {
      return NextResponse.json({
        order_id: order.order_id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
      });
    }

    const initiatedAt = new Date(order.initiated_at);
    const now = new Date();
    const ageMinutes = (now.getTime() - initiatedAt.getTime()) / 60000;
    
    if (ageMinutes > 30) {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = 'expired', closed_at = NOW(), close_reason = 'timeout-30min' WHERE order_id = $1 AND status IN ('pending', 'processing')",
        [order.order_id]
      );
      return NextResponse.json({
        order_id: order.order_id,
        status: "expired",
        amount: order.amount,
        currency: order.currency,
      });
    }

    if (!order.gateway_transid) {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET last_checked_at = NOW() WHERE order_id = $1",
        [order.order_id]
      );
      return NextResponse.json({
        order_id: order.order_id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        message: "Payment still initiating, check again in a few seconds",
      });
    }

    const azamPayConfig = {
      environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT || "sandbox") as "sandbox" | "production",
      appName: process.env.PLATFORM_AZAMPAY_APP_NAME || "",
      clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID || "",
      clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET || "",
      apiKey: process.env.PLATFORM_AZAMPAY_API_KEY || "",
    };

    const pgReferenceId = order.gateway_transid;
    const statusResult = await transactionStatus(azamPayConfig, {
      pgReferenceId,
      bankName: order.mno_provider,
    });

    const rawStatus = statusResult.data?.[0]?.status || "UNKNOWN";
    const newStatus = mapAzamPayStatus(rawStatus);
    const verifiedAmount = extractAmount(statusResult);
    const verifiedReference = extractReference(statusResult);

    if (newStatus === "paid") {
      if (!verifiedAmount || parseFloat(verifiedAmount) !== parseFloat(order.amount)) {
        await pool.query(
          "UPDATE public.platform_checkout_orders SET status = 'failed', closed_at = NOW(), close_reason = 'amount-mismatch' WHERE order_id = $1",
          [order.order_id]
        );
        return NextResponse.json({
          order_id: order.order_id,
          status: "failed",
          amount: order.amount,
          currency: order.currency,
          error: "Payment amount mismatch",
        });
      }

      try {
        await pool.query(
          "SELECT public.settle_verified_platform_order($1, $2, $3, $4, $5)",
          [
            order.order_id,
            parseFloat(verifiedAmount),
            order.currency,
            verifiedReference || order.gateway_transid,
            order.gateway_transid
          ]
        );
        
        return NextResponse.json({
          order_id: order.order_id,
          status: "paid",
          amount: order.amount,
          currency: order.currency,
          gateway_reference: verifiedReference,
        });
      } catch (settleErr) {
        console.error("[poll-status] Settlement failed:", settleErr);
        return NextResponse.json({ error: "Settlement failed" }, { status: 500 });
      }
    } else if (newStatus === "failed") {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = 'failed', closed_at = NOW(), close_reason = 'gateway-rejected' WHERE order_id = $1",
        [order.order_id]
      );
      return NextResponse.json({
        order_id: order.order_id,
        status: "failed",
        amount: order.amount,
        currency: order.currency,
      });
    } else {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = $2, last_checked_at = NOW() WHERE order_id = $1",
        [order.order_id, newStatus]
      );
    }

    return NextResponse.json({
      order_id: order.order_id,
      status: newStatus,
      amount: order.amount,
      currency: order.currency,
      gateway_reference: order.gateway_transid,
    });
  } catch (err) {
    const azErr = err as AzamPayError;
    console.error("[poll-status] Error:", azErr.message, azErr.code);
    
    return NextResponse.json({
      error: "Failed to query payment status",
      message: azErr.message || "Unknown error",
      retry: true,
    }, { status: 502 });
  }
}