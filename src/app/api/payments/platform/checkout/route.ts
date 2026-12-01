import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { getSessionUserId } from "@/lib/auth";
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

/**
 * POST /api/payments/platform/checkout
 *
 * Initiates an AzamPay MNO checkout for a platform subscription invoice.
 * Uses PLATFORM_AZAMPAY_* credentials (separate from school payment_gateways).
 *
 * A platform subscription payment can NEVER create a student payment,
 * school receipt, invoice allocation, or school cashbook entry.
 *
 * SECURITY:
 *   - Session-based auth: caller must be an authenticated user.
 *   - Caller must be an active member of the specified school with
 *     'settings.manage' permission (school owner or platform admin).
 *   - Invoice must belong to the caller's school.
 *   - Phone and provider are validated server-side.
 *   - Platform AzamPay credentials must be fully configured.
 */
export async function POST(req: NextRequest) {
  // --- 1. Session authentication ---
  const userId = await getSessionUserId();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }

  // --- 2. Parse and validate request body ---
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

  // Validate UUID formats
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRe.test(school_id) || !uuidRe.test(invoice_id)) {
    return NextResponse.json({ ok: false, error: "Invalid ID format" }, { status: 400 });
  }

  // --- 3. Verify caller is an active member of the school with billing permission ---
  const membership = (await pool.query<{ has_perm: boolean }>(
    `select exists (
       select 1
       from public.school_memberships m
       join public.schools s on s.id = m.school_id
       where m.school_id = $1
         and m.user_id = $2
         and m.status = 'active'
         and s.status = 'active'
     ) as is_member,
     exists (
       select 1
       from public.school_memberships m2
       join public.membership_roles mr on mr.membership_id = m2.id and mr.school_id = m2.school_id
       join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
       join public.permissions p on p.id = rp.permission_id
       where m2.school_id = $1
         and m2.user_id = $2
         and m2.status = 'active'
         and p.key = 'settings.manage'
     ) as has_perm`,
    [school_id, userId],
  )).rows[0];

  // Platform admins can also initiate platform checkouts
  const isPlatformAdmin = (await pool.query<{ is_admin: boolean }>(
    "select exists (select 1 from public.platform_admins where user_id = $1) as is_admin",
    [userId],
  )).rows[0]?.is_admin ?? false;

  if (!isPlatformAdmin && (!membership?.has_perm)) {
    return NextResponse.json({ ok: false, error: "Forbidden: settings.manage permission required" }, { status: 403 });
  }

  // --- 4. Validate phone format ---
  const cleanPhone = phone.replace(/\D/g, "");
  if (!/^[0-9]{9,15}$/.test(cleanPhone)) {
    return NextResponse.json({ ok: false, error: "Invalid phone format" }, { status: 400 });
  }

  const provider: MnoProvider = (mno_provider ?? "Azampesa") as MnoProvider;
  const validProviders = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"];
  if (!validProviders.includes(provider)) {
    return NextResponse.json({ ok: false, error: `Unsupported provider: ${provider}` }, { status: 400 });
  }

  // --- 5. Verify platform AzamPay credentials are configured ---
  const cfg = getPlatformAzamPayConfig();
  if (!cfg.clientId || !cfg.clientSecret || !cfg.apiKey) {
    return NextResponse.json({ ok: false, error: "Payment provider not configured" }, { status: 503 });
  }

  try {
    // --- 6. Verify the invoice exists, belongs to the school, and is payable ---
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

    // --- 7. Create platform checkout order ---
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

    // --- 8. Initiate AzamPay MNO checkout ---
    const resp = await mnoCheckout(cfg, {
      amount: parseFloat(inv.total_amount),
      currency: inv.currency,
      externalId: order.order_id,
      provider,
      accountNumber: cleanPhone,
    });

    // --- 9. Audit log ---
    await pool.query(
      "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'checkout', $2, $3)",
      [order.order_id, JSON.stringify({ initiated_by: userId, provider, phone_last4: cleanPhone.slice(-4) }), resp.success ? "initiated" : "failed"],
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
