import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { mnoCheckout, AzamPayError } from "@/lib/payments/azampay/client";
import type { MnoProvider } from "@/lib/payments/azampay/config";
import type { AzamPayConfig } from "@/lib/payments/azampay/config";

export const dynamic = "force-dynamic";

function getPlatformAzamPayConfig(): AzamPayConfig {
  return {
    environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
    appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "shule-desk-platform",
    clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
    apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
  };
}

function buildPlatformWebhookUrl(req: NextRequest): string {
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  const host = req.headers.get("host") ?? req.nextUrl.host;
  return `${proto}://${host}/api/payments/platform/webhook`;
}

/**
 * POST /api/payments/platform/checkout
 *
 * Initiates an AzamPay MNO checkout for a platform subscription invoice.
 * Uses PLATFORM_AZAMPAY_* credentials (separate from school payment_gateways).
 *
 * A platform subscription payment can NEVER create a student payment,
 * school receipt, invoice allocation, or school cashbook entry.
 */
export async function POST(req: NextRequest) {
  let body: { school_id?: string; invoice_id?: string; phone?: string; mno_provider?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  const { school_id, invoice_id, phone, mno_provider } = body;

  if (!school_id || !invoice_id || !phone) {
    return NextResponse.json({ ok: false, error: "school_id, invoice_id, and phone are required" }, { status: 400 });
  }

  // Validate phone format (country-code prefixed digits)
  const cleanPhone = phone.replace(/\D/g, "");
  if (!/^[0-9]{9,15}$/.test(cleanPhone)) {
    return NextResponse.json({ ok: false, error: "Invalid phone format" }, { status: 400 });
  }

  const provider: MnoProvider = (mno_provider ?? "Azampesa") as MnoProvider;
  const validProviders = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"];
  if (!validProviders.includes(provider)) {
    return NextResponse.json({ ok: false, error: `Unsupported provider: ${provider}` }, { status: 400 });
  }

  try {
    // Verify the invoice exists and is issued (not paid/void)
    const inv = (await pool.query<{
      id: string; school_id: string; total_amount: string; currency: string; status: string;
      invoice_number: string;
    }>(
      "select id, school_id, total_amount::text, currency, status, invoice_number from public.platform_subscription_invoices where id = $1 and status = 'issued'",
      [invoice_id],
    )).rows[0];

    if (!inv) {
      return NextResponse.json({ ok: false, error: "Invoice not found or not payable" }, { status: 404 });
    }

    if (inv.school_id !== school_id) {
      return NextResponse.json({ ok: false, error: "Invoice does not belong to this school" }, { status: 403 });
    }

    // Create platform checkout order
    const orderResult = await pool.query<{
      order_id: string; public_token: string;
    }>(
      "select order_id, public_token from public.create_platform_checkout($1::uuid, $2::uuid, $3::text)",
      [school_id, invoice_id, provider.toLowerCase().replace(/\s/g, "_")],
    );
    const order = orderResult.rows[0];
    if (!order) {
      return NextResponse.json({ ok: false, error: "Failed to create checkout order" }, { status: 500 });
    }

    // Initiate AzamPay MNO checkout with platform credentials
    const cfg = getPlatformAzamPayConfig();
    const notificationUrl = buildPlatformWebhookUrl(req);

    const resp = await mnoCheckout(cfg, {
      amount: parseFloat(inv.total_amount),
      currency: inv.currency,
      externalId: order.order_id,
      provider,
      accountNumber: cleanPhone,
    });

    // Log the checkout initiation
    await pool.query(
      "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'checkout', $2, $3)",
      [order.order_id, JSON.stringify({ response: resp }), resp.success ? "initiated" : "failed"],
    );

    // Update order with gateway reference
    if (resp.transactionId) {
      await pool.query(
        "update public.platform_checkout_orders set gateway_transid = $1, status = 'processing' where order_id = $2",
        [resp.transactionId, order.order_id],
      );
    }

    return NextResponse.json({
      ok: true,
      order_id: order.order_id,
      public_token: order.public_token,
      invoice: {
        id: inv.id,
        number: inv.invoice_number,
        amount: inv.total_amount,
        currency: inv.currency,
      },
      provider,
      gateway_reference: resp.transactionId ?? null,
    });
  } catch (e) {
    if (e instanceof AzamPayError) {
      return NextResponse.json({ ok: false, error: e.message, code: e.code }, { status: 400 });
    }
    console.error("[platform-checkout] unexpected error", (e as Error).message);
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
