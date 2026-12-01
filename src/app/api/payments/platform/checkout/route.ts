import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/db";
import { getSessionUserId } from "@/lib/auth";
import { mnoCheckout, AzamPayError } from "@/lib/payments/azampay/client";
import { toAzamPayPhone, isMnoProvider, type MnoProvider } from "@/lib/payments/azampay/config";
import { normalizeToE164 } from "@/lib/phone";
import type { AzamPayConfig } from "@/lib/payments/azampay/config";

export const dynamic = "force-dynamic";

/**
 * Canonical provider names — title-cased, matching both the AzamPay API
 * and the SQL validation in create_platform_checkout().
 */
const VALID_PROVIDERS = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"] as const;

function getPlatformAzamPayConfig(): AzamPayConfig {
  const appName = process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "shule-desk-platform";
  const clientId = process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "";
  const apiKey = process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "";
  return {
    environment: (process.env.PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox") as "sandbox" | "production",
    appName,
    clientId,
    clientSecret,
    apiKey,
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
 *   - Caller must be an active member of the school with 'settings.manage'
 *     permission, OR be a platform administrator.
 *   - Invoice must belong to the caller's school.
 *   - Phone is normalized to AzamPay format (digits only, country-code prefixed).
 *   - Provider is passed in canonical title-case to both SQL and AzamPay API.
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

  // --- 3. Verify caller authorization ---
  // Check platform admin status first (admins can pay for any school)
  const isPlatformAdmin = (await pool.query<{ is_admin: boolean }>(
    "select exists (select 1 from public.platform_admins where user_id = $1) as is_admin",
    [userId],
  )).rows[0]?.is_admin ?? false;

  let hasPermission = isPlatformAdmin;

  if (!hasPermission) {
    // Non-admin: must be school member with settings.manage
    const membership = (await pool.query<{ has_perm: boolean }>(
      `select exists (
         select 1
         from public.school_memberships m
         join public.schools s on s.id = m.school_id
         join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
         join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
         join public.permissions p on p.id = rp.permission_id
         where m.school_id = $1
           and m.user_id = $2
           and m.status = 'active'
           and s.status = 'active'
           and p.key = 'settings.manage'
       ) as has_perm`,
      [school_id, userId],
    )).rows[0];
    hasPermission = membership?.has_perm ?? false;
  }

  if (!hasPermission) {
    return NextResponse.json({ ok: false, error: "Forbidden: settings.manage permission or platform admin required" }, { status: 403 });
  }

  // --- 4. Validate and normalize phone ---
  const e164Phone = normalizeToE164(phone);
  if (!e164Phone) {
    return NextResponse.json({ ok: false, error: "Invalid phone number" }, { status: 400 });
  }
  // AzamPay format: digits only, country-code prefixed, no + (e.g. 255712345678)
  const azamPhone = toAzamPayPhone(e164Phone);
  if (!/^[0-9]{9,15}$/.test(azamPhone)) {
    return NextResponse.json({ ok: false, error: "Invalid phone format for payment provider" }, { status: 400 });
  }

  // --- 5. Validate provider (canonical title-case) ---
  const provider: MnoProvider = (mno_provider ?? "Azampesa") as MnoProvider;
  if (!VALID_PROVIDERS.includes(provider as typeof VALID_PROVIDERS[number])) {
    return NextResponse.json({ ok: false, error: `Unsupported provider: ${provider}` }, { status: 400 });
  }

  // --- 6. Verify platform AzamPay credentials are fully configured ---
  const cfg = getPlatformAzamPayConfig();
  if (!cfg.appName || !cfg.clientId || !cfg.clientSecret || !cfg.apiKey) {
    return NextResponse.json({ ok: false, error: "Payment provider not configured" }, { status: 503 });
  }

  try {
    // --- 7. Verify the invoice exists, belongs to the school, and is payable ---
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

    // --- 8. Create platform checkout order ---
    // IMPORTANT: Pass provider in CANONICAL TITLE-CASE (e.g. "Airtel", "Azampesa")
    // to match the SQL validation in create_platform_checkout().
    const orderResult = await pool.query<{
      order_id: string; public_token: string;
    }>(
      "select order_id, public_token from public.create_platform_checkout($1::uuid, $2::uuid, $3::text)",
      [school_id, invoice_id, provider],  // Title-case, NOT lowercased
    );
    const order = orderResult.rows[0];
    if (!order) {
      return NextResponse.json({ ok: false, error: "Failed to create checkout order" }, { status: 500 });
    }

    // --- 9. Initiate AzamPay MNO checkout ---
    const resp = await mnoCheckout(cfg, {
      amount: Math.round(parseFloat(inv.total_amount)),  // TZS is integer-only
      currency: inv.currency,
      externalId: order.order_id,
      provider,
      accountNumber: azamPhone,
    });

    // --- 10. Audit log ---
    await pool.query(
      "insert into public.platform_checkout_events (order_id, kind, payload, result) values ($1, 'checkout', $2, $3)",
      [order.order_id, JSON.stringify({ initiated_by: userId, provider, phone_last4: azamPhone.slice(-4) }), resp.success ? "initiated" : "failed"],
    );

    // Update order with gateway reference and transaction ID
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
