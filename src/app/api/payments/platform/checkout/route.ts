import { NextRequest, NextResponse } from "next/server";
import { getSessionUserId } from "@/lib/auth";
import { withUser } from "@/lib/db";
import { mnoCheckout, AzamPayError } from "@/lib/payments/azampay/client";
import { toAzamPayPhone, type MnoProvider } from "@/lib/payments/azampay/config";
import { normalizeToE164 } from "@/lib/phone";
import type { AzamPayConfig } from "@/lib/payments/azampay/config";
import { FeeInputError, toSafeWholeAmount } from "@/lib/fees/money";
import { platformAzamPayEnvironment } from "@/lib/payments/azampay/environment";

export const dynamic = "force-dynamic";

const VALID_PROVIDERS = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"] as const;

/**
 * The provider environment is read explicitly (S2-034). It used to default to
 * "sandbox" when PLATFORM_AZAMPAY_ENVIRONMENT was absent, which is the defect
 * PAY-003 fixed in the settlement module: sandbox and production are different
 * hosts, so a forgot-the-variable deployment would initiate real checkouts
 * against the sandbox host and collect nothing. Returns null when unset or
 * unrecognised so the caller fails closed with 503.
 */
function platformEnvironment() {
  const r = platformAzamPayEnvironment();
  return r.ok ? r.environment : null;
}

function getPlatformAzamPayConfig(): AzamPayConfig | null {
  const environment = platformEnvironment();
  if (!environment) return null;
  return {
    environment,
    appName: process.env.PLATFORM_AZAMPAY_APP_NAME?.trim() ?? "",
    clientId: process.env.PLATFORM_AZAMPAY_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.PLATFORM_AZAMPAY_CLIENT_SECRET?.trim() ?? "",
    apiKey: process.env.PLATFORM_AZAMPAY_API_KEY?.trim() ?? "",
  };
}

/**
 * POST /api/payments/platform/checkout
 *
 * TRUSTED EXECUTION PATH:
 *   - Session auth via getSessionUserId()
 *   - All DB calls go through withUser(userId, ...) which:
 *     1. Sets the DB role to DB_APP_ROLE (authenticated)
 *     2. Sets request.jwt.claim.sub so auth.uid() resolves correctly
 *     3. Wraps in a transaction
 *   - create_platform_checkout() SQL validates auth.uid() internally
 *   - Provider is passed in canonical title-case
 *   - Phone is normalized via toAzamPayPhone()
 *   - Failed AzamPay calls mark the order as failed (no orphan pending orders)
 */
export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }

  let body: { school_id?: string; invoice_id?: string; phone?: string; mno_provider?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  const { school_id, invoice_id, phone, mno_provider } = body;
  if (!school_id || !invoice_id || !phone) {
    return NextResponse.json({ ok: false, error: "school_id, invoice_id, and phone are required" }, { status: 400 });
  }

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRe.test(school_id) || !uuidRe.test(invoice_id)) {
    return NextResponse.json({ ok: false, error: "Invalid ID format" }, { status: 400 });
  }

  // Phone normalization
  const e164Phone = normalizeToE164(phone);
  if (!e164Phone) {
    return NextResponse.json({ ok: false, error: "Invalid phone number" }, { status: 400 });
  }
  const azamPhone = toAzamPayPhone(e164Phone);

  // Provider validation (title-case)
  const provider: MnoProvider = (mno_provider ?? "Azampesa") as MnoProvider;
  if (!VALID_PROVIDERS.includes(provider as typeof VALID_PROVIDERS[number])) {
    return NextResponse.json({ ok: false, error: `Unsupported provider: ${provider}` }, { status: 400 });
  }

  // Authorize and bind the invoice to the school before provider configuration
  // is inspected. This keeps unauthorized/cross-tenant requests fail-closed and
  // avoids exposing provider readiness to callers who cannot initiate checkout.
  try {
    const preflight = await withUser(userId, async (db) => {
      const allowed = (await db.query<{ allowed: boolean }>(
        `select public.is_platform_admin() or exists (
           select 1 from public.school_memberships m
           join public.schools s on s.id=m.school_id
           join public.membership_roles mr on mr.membership_id=m.id and mr.school_id=m.school_id
           join public.role_permissions rp on rp.role_id=mr.role_id and rp.school_id=mr.school_id
           join public.permissions p on p.id=rp.permission_id
           where m.school_id=$1 and m.user_id=auth.uid() and m.status='active' and s.status='active'
             and p.key='settings.manage') as allowed`, [school_id])).rows[0]?.allowed ?? false;
      if (!allowed) return { status: 403, error: "Forbidden: settings.manage or platform admin required" };
      const invoice = (await db.query<{ school_id: string }>(
        "select school_id from public.platform_subscription_invoices where id=$1 and status='issued'", [invoice_id])).rows[0];
      if (!invoice) return { status: 404, error: "Invoice not found or not payable" };
      if (invoice.school_id !== school_id) return { status: 403, error: "Invoice does not belong to this school" };
      return null;
    });
    if (preflight) return NextResponse.json({ ok: false, error: preflight.error }, { status: preflight.status });
  } catch {
    return NextResponse.json({ ok: false, error: "Checkout authorization failed" }, { status: 503 });
  }

  // Provider readiness is checked only after authorization and invoice binding.
  // An unset/invalid PLATFORM_AZAMPAY_ENVIRONMENT yields no config at all, so a
  // misconfigured deployment refuses here instead of quietly using sandbox hosts.
  const cfg = getPlatformAzamPayConfig();
  if (!cfg || !cfg.appName || !cfg.clientId || !cfg.clientSecret || !cfg.apiKey) {
    return NextResponse.json({ ok: false, error: "Payment provider not configured" }, { status: 503 });
  }

  try {
    // PHASE 1: Create order in DB transaction (commit before calling AzamPay)
    // P2-A: External calls must happen outside DB transactions to avoid holding connections
    const phase1Result = await withUser(userId, async (db) => {
      // Verify authorization (platform admin OR school member with settings.manage)
      // FIXED: Use public.is_platform_admin() to avoid RLS permission denied on platform_admins table
      const authCheck = (await db.query<{ is_admin: boolean; has_perm: boolean }>(
        `select
           public.is_platform_admin() as is_admin,
           exists (
             select 1 from public.school_memberships m
             join public.schools s on s.id = m.school_id
             join public.membership_roles mr on mr.membership_id = m.id and mr.school_id = m.school_id
             join public.role_permissions rp on rp.role_id = mr.role_id and rp.school_id = mr.school_id
             join public.permissions p on p.id = rp.permission_id
             where m.school_id = $1 and m.user_id = auth.uid() and m.status = 'active' and s.status = 'active'
               and p.key = 'settings.manage'
           ) as has_perm`,
        [school_id],
      )).rows[0];

      if (!authCheck?.is_admin && !authCheck?.has_perm) {
        return { error: "Forbidden: settings.manage or platform admin required", status: 403 } as const;
      }

      // Verify invoice
      const inv = (await db.query<{
        id: string; school_id: string; total_amount: string; currency: string; status: string;
        invoice_number: string;
      }>(
        "select id, school_id, total_amount::text, currency, status, invoice_number from public.platform_subscription_invoices where id = $1 and status = 'issued'",
        [invoice_id],
      )).rows[0];

      if (!inv) return { error: "Invoice not found or not payable", status: 404 } as const;
      if (inv.school_id !== school_id) return { error: "Invoice does not belong to this school", status: 403 } as const;

      // Create platform checkout order (idempotent — reuses existing pending order)
      const orderResult = await db.query<{ order_id: string; public_token: string; reused: boolean }>(
        "select order_id, public_token, reused from public.create_platform_checkout($1::uuid, $2::uuid, $3::text)",
        [school_id, invoice_id, provider],
      );
      const order = orderResult.rows[0];
      if (!order) return { error: "Failed to create checkout order", status: 500 } as const;

      // Return order details (transaction will commit here)
      return {
        ok: true as const,
        order_id: order.order_id,
        public_token: order.public_token,
        reused: order.reused,
        invoice: inv,
      };
    });

    if ("error" in phase1Result) {
      return NextResponse.json({ ok: false, error: phase1Result.error }, { status: phase1Result.status });
    }

    // If the order was REUSED (already existed), do NOT re-initiate MNO checkout.
    if (phase1Result.reused) {
      return NextResponse.json({
        ok: true,
        order_id: phase1Result.order_id,
        public_token: phase1Result.public_token,
        reused: true,
        invoice: {
          id: phase1Result.invoice.id,
          number: phase1Result.invoice.invoice_number,
          amount: phase1Result.invoice.total_amount,
          currency: phase1Result.invoice.currency,
        },
        provider,
        gateway_reference: null,
      });
    }

    // PHASE 2: Call AzamPay (outside DB transaction). Convert the NUMERIC text
    // exactly; never round or truncate a financial amount.
    let gatewayAmount: number;
    try {
      gatewayAmount = toSafeWholeAmount(phase1Result.invoice.total_amount);
    } catch (e) {
      const message = e instanceof FeeInputError ? e.message : "Invalid invoice amount";
      return NextResponse.json({ ok: false, error: message }, { status: 422 });
    }

    let resp;
    try {
      resp = await mnoCheckout(cfg, {
        amount: gatewayAmount,
        currency: phase1Result.invoice.currency,
        externalId: phase1Result.order_id,
        provider,
        accountNumber: azamPhone,
      });
    } catch (azErr) {
      // P0-E: Distinguish between confirmed rejections and ambiguous errors
      const errMsg = (azErr as AzamPayError).message || "";
      const errCode = (azErr as AzamPayError).code || "";

      const isExplicitRejection =
        errCode === "INVALID_PHONE" ||
        errCode === "INSUFFICIENT_FUNDS" ||
        errCode === "INVALID_AMOUNT" ||
        errCode === "PROVIDER_UNAVAILABLE" ||
        errMsg.includes("Invalid phone") ||
        errMsg.includes("Insufficient funds") ||
        errMsg.includes("Invalid amount");

      // PHASE 3: Update order status in separate DB transaction
      await withUser(userId, async (db) => {
        await db.query(
          "select public.record_platform_checkout_attempt($1,$2,null,$3,$4::jsonb)",
          [
            phase1Result.order_id,
            isExplicitRejection ? "rejected" : "uncertain",
            isExplicitRejection ? `mno-rejected-${errCode || "unknown"}` : "provider-transport-uncertain",
            JSON.stringify({ provider, error_code: errCode || "provider-error" }),
          ],
        );
      });

      if (isExplicitRejection) {
        return NextResponse.json({ ok: false, error: errMsg || "Payment rejected" }, { status: 400 });
      } else {
        // Return success but with warning - order remains active for reconciliation
        return NextResponse.json({
          ok: true,
          order_id: phase1Result.order_id,
          public_token: phase1Result.public_token,
          reused: false,
          invoice: {
            id: phase1Result.invoice.id,
            number: phase1Result.invoice.invoice_number,
            amount: phase1Result.invoice.total_amount,
            currency: phase1Result.invoice.currency,
          },
          provider,
          gateway_reference: null,
          warning: "Payment initiation may be delayed. Check status in a few minutes.",
        });
      }
    }

    if (!resp.success) {
      await withUser(userId, (db) => db.query(
        "select public.record_platform_checkout_attempt($1,'rejected',null,$2,$3::jsonb)",
        [phase1Result.order_id, resp.message ?? "provider-rejected", JSON.stringify({ provider })],
      ));
      return NextResponse.json({ ok: false, error: resp.message ?? "Payment rejected" }, { status: 400 });
    }

    // PHASE 3: Record the provider response through the narrow database
    // transition function. Direct writes to order/event tables are revoked.
    await withUser(userId, async (db) => {
      await db.query(
        "select public.record_platform_checkout_attempt($1,'initiated',$2,null,$3::jsonb)",
        [
          phase1Result.order_id,
          resp.transactionId ?? null,
          JSON.stringify({ initiated_by: userId, provider, phone_last4: azamPhone.slice(-4) }),
        ],
      );
    });

    return NextResponse.json({
      ok: true,
      order_id: phase1Result.order_id,
      public_token: phase1Result.public_token,
      reused: false,
      invoice: {
        id: phase1Result.invoice.id,
        number: phase1Result.invoice.invoice_number,
        amount: phase1Result.invoice.total_amount,
        currency: phase1Result.invoice.currency,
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