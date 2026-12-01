import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { transactionStatus, mapAzamPayStatus, extractAmount, extractReference } from "@/lib/payments/azampay/client";
import { AzamPayError } from "@/lib/payments/azampay/client";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let body: { public_token?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { public_token } = body;
  if (!public_token || typeof public_token !== "string" || !/^[0-9a-f]{32}$/i.test(public_token)) {
    return NextResponse.json({ error: "Invalid token format" }, { status: 400 });
  }

  try {
    const order = (await pool.query<{
      order_id: string; school_id: string; invoice_id: string; amount: string;
      currency: string; mno_provider: string; status: string; gateway_transid: string | null; initiated_at: string;
    }>(
      `SELECT order_id, school_id, invoice_id, amount::text, currency, mno_provider, status, gateway_transid, initiated_at::text
       FROM public.platform_checkout_orders WHERE public_token = $1`,
      [public_token]
    )).rows[0];

    if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });

    if (["paid", "failed", "expired"].includes(order.status)) {
      return NextResponse.json({ order_id: order.order_id, status: order.status, amount: order.amount, currency: order.currency });
    }

    const ageMinutes = (new Date().getTime() - new Date(order.initiated_at).getTime()) / 60000;
    if (ageMinutes > 30) {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = 'expired', closed_at = NOW(), close_reason = 'timeout-30min' WHERE order_id = $1 AND status IN ('pending', 'processing')",
        [order.order_id]
      );
      return NextResponse.json({ order_id: order.order_id, status: "expired", amount: order.amount, currency: order.currency });
    }

    if (!order.gateway_transid) {
      await pool.query("UPDATE public.platform_checkout_orders SET last_checked_at = NOW() WHERE order_id = $1", [order.order_id]);
      return NextResponse.json({ order_id: order.order_id, status: order.status, amount: order.amount, currency: order.currency, message: "Initiating" });
    }

    const azamPayConfig = {
      environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT || "sandbox") as "sandbox" | "production",
      appName: process.env.PLATFORM_AZAMPAY_APP_NAME || "",
      clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID || "",
      clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET || "",
      apiKey: process.env.PLATFORM_AZAMPAY_API_KEY || "",
    };

    const statusResult = await transactionStatus(azamPayConfig, {
      pgReferenceId: order.gateway_transid,
      bankName: order.mno_provider,
    });

    const newStatus = mapAzamPayStatus(statusResult.data?.[0]?.status || "UNKNOWN");
    const verifiedAmount = extractAmount(statusResult);
    const verifiedReference = extractReference(statusResult);
    const verifiedCurrency = statusResult.data?.[0]?.currency || order.currency; // P1-3 fix

    if (newStatus === "paid") {
      if (!verifiedAmount || parseFloat(verifiedAmount) !== parseFloat(order.amount) || verifiedCurrency !== order.currency) {
        await pool.query(
          "UPDATE public.platform_checkout_orders SET status = 'failed', closed_at = NOW(), close_reason = 'amount-currency-mismatch' WHERE order_id = $1 AND status IN ('pending', 'processing')",
          [order.order_id]
        );
        return NextResponse.json({ order_id: order.order_id, status: "failed", amount: order.amount, currency: order.currency, error: "Mismatch" });
      }

      const client = await pool.connect();
      try {
        await client.query("begin");

        // FIX P0-4: Find admin BEFORE switching to settlement_service
        const admin = (await client.query<{ user_id: string }>(
          "select user_id from public.platform_admins order by created_at limit 1",
        )).rows[0];
        if (!admin) throw new Error("No platform admin configured");

        await client.query("set local role settlement_service");
        const tokenResult = await client.query<{ token: string }>(
          "select public.issue_settlement_token($1, $2, $3, $4, $5, 'platform_subscription') as token",
          // FIX P1-1: Correct parameter order (transid, then reference)
          [order.school_id, order.order_id, verifiedAmount, order.gateway_transid, verifiedReference || order.gateway_transid]
        );
        const token = tokenResult.rows[0]?.token;
        if (!token) throw new Error("Failed to issue settlement token");

        const appRole = process.env.DB_APP_ROLE ?? "authenticated";
        await client.query(`set local role ${appRole}`);
        await client.query("select set_config('request.jwt.claim.sub', $1, true)", [admin.user_id]);

        await client.query("select public.settle_verified_platform_order($1)", [token]);
        await client.query("commit");

        return NextResponse.json({ order_id: order.order_id, status: "paid", amount: order.amount, currency: order.currency, gateway_reference: verifiedReference });
      } catch (settleErr) {
        await client.query("rollback").catch(() => undefined);
        console.error("[poll-status] Settlement failed:", settleErr);
        return NextResponse.json({ error: "Settlement failed" }, { status: 500 });
      } finally {
        client.release();
      }

    } else if (newStatus === "failed") {
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = 'failed', closed_at = NOW(), close_reason = 'gateway-rejected' WHERE order_id = $1 AND status IN ('pending', 'processing')",
        [order.order_id]
      );
      return NextResponse.json({ order_id: order.order_id, status: "failed", amount: order.amount, currency: order.currency });
    } else {
      // FIX P1-2: Prevent status regression
      await pool.query(
        "UPDATE public.platform_checkout_orders SET status = $2, last_checked_at = NOW() WHERE order_id = $1 AND status IN ('pending', 'processing')",
        [order.order_id, newStatus]
      );
    }

    return NextResponse.json({ order_id: order.order_id, status: newStatus, amount: order.amount, currency: order.currency, gateway_reference: order.gateway_transid });
  } catch (err) {
    const azErr = err as AzamPayError;
    console.error("[poll-status] Error:", azErr.message, azErr.code);
    return NextResponse.json({ error: "Failed to query payment status", retry: true }, { status: 502 });
  }
}