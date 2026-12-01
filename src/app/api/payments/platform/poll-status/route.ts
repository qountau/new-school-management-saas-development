import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";
import { transactionStatus, mapAzamPayStatus, extractAmount, extractReference } from "@/lib/payments/azampay/client";
import type { AzamPayError } from "@/lib/payments/azampay/client";

export const dynamic = "force-dynamic";

/**
 * POST /api/payments/platform/poll-status
 *
 * Server-side polling endpoint for MNO payment status.
 * Since MNO checkout does NOT support callback_url, the frontend
 * must poll this endpoint to check payment status.
 *
 * This endpoint:
 * 1. Validates the request (authenticated user + valid token)
 * 2. Queries AzamPay transaction status API
 * 3. Updates the order status if changed
 * 4. Returns current status
 *
 * Rate limiting: Frontend should poll every 5-10 seconds, max 5 minutes.
 */
export async function POST(req: NextRequest) {
  // Validate CRON_SECRET or authenticated user
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization");
  
  // Allow either CRON_SECRET bearer or authenticated user
  if (!cronSecret || !bearerMatches(authHeader, cronSecret)) {
    // Check if user is authenticated
    const userId = req.headers.get("x-user-id");
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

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
    // Fetch the order
    const order = (await pool.query<{
      order_id: string;
      school_id: string;
      invoice_id: string;
      amount: string;
      currency: string;
      mno_provider: string;
      status: string;
      gateway_reference: string | null;
      initiated_at: string;
    }>(
      `SELECT order_id, school_id, invoice_id, amount::text, currency, mno_provider, 
              status, gateway_reference, initiated_at::text
       FROM public.platform_checkout_orders
       WHERE public_token = $1`,
      [public_token]
    )).rows[0];

    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    // If already settled, return immediately
    if (order.status === "paid" || order.status === "failed") {
      return NextResponse.json({
        order_id: order.order_id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
      });
    }

    // Check if order is too old (abandoned after 30 minutes)
    const initiatedAt = new Date(order.initiated_at);
    const now = new Date();
    const ageMinutes = (now.getTime() - initiatedAt.getTime()) / 60000;
    
    if (ageMinutes > 30) {
      // Mark as expired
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

    // We need the gateway_reference (AzamPay transaction ID) to query status
    // If not available yet, the payment might still be processing
    if (!order.gateway_reference) {
      // No gateway reference yet, payment might still be initiating
      // Update last_checked_at and return current status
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

    // Query AzamPay transaction status
    const azamPayConfig = {
      environment: (process.env.AZAMPAY_ENVIRONMENT || "sandbox") as "sandbox" | "production",
      appName: process.env.AZAMPAY_APP_NAME || "",
      clientId: process.env.AZAMPAY_CLIENT_ID || "",
      clientSecret: process.env.AZAMPAY_CLIENT_SECRET || "",
      apiKey: process.env.AZAMPAY_API_KEY || "",
    };

    const pgReferenceId = order.gateway_reference;
    const statusResult = await transactionStatus(azamPayConfig, {
      pgReferenceId,
      bankName: order.mno_provider,
    });

    // Map AzamPay status to our status
    const rawStatus = statusResult.data?.[0]?.status || "UNKNOWN";
    const newStatus = mapAzamPayStatus(rawStatus);
    const verifiedAmount = extractAmount(statusResult);
    const verifiedReference = extractReference(statusResult);

    // If status changed, update the order
    if (newStatus !== order.status) {
      if (newStatus === "paid") {
        // Verify amount matches
        if (verifiedAmount && parseFloat(verifiedAmount) !== parseFloat(order.amount)) {
          // Amount mismatch - mark as failed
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

        // Mark as paid and trigger settlement
        await pool.query(
          "UPDATE public.platform_checkout_orders SET status = 'paid', settled_at = NOW(), gateway_reference = COALESCE($2, gateway_reference) WHERE order_id = $1",
          [order.order_id, verifiedReference]
        );

        // Trigger settlement (this would normally be done by a webhook or cron)
        // For now, we'll just mark it as paid and let the cron handle settlement
        // In production, you might want to call the settlement function directly here

        return NextResponse.json({
          order_id: order.order_id,
          status: "paid",
          amount: order.amount,
          currency: order.currency,
          gateway_reference: verifiedReference || order.gateway_reference,
        });
      } else if (newStatus === "failed") {
        // Mark as failed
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
        // Still processing - update last_checked_at
        await pool.query(
          "UPDATE public.platform_checkout_orders SET status = $2, last_checked_at = NOW() WHERE order_id = $1",
          [order.order_id, newStatus]
        );
      }
    } else {
      // Status unchanged, just update last_checked_at
      await pool.query(
        "UPDATE public.platform_checkout_orders SET last_checked_at = NOW() WHERE order_id = $1",
        [order.order_id]
      );
    }

    return NextResponse.json({
      order_id: order.order_id,
      status: newStatus,
      amount: order.amount,
      currency: order.currency,
      gateway_reference: order.gateway_reference,
    });
  } catch (err) {
    const azErr = err as AzamPayError;
    console.error("[poll-status] Error:", azErr.message, azErr.code);
    
    // Don't fail the request on AzamPay errors - return current status
    // The next poll will retry
    return NextResponse.json({
      error: "Failed to query payment status",
      message: azErr.message || "Unknown error",
      retry: true,
    }, { status: 502 });
  }
}
