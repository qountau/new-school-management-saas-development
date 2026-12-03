import { NextRequest, NextResponse } from "next/server";
import { bearerMatches } from "@/lib/payments/bearer";
import {
  reconcilePlatformOrder, platformProviderConfig, withSettlementRole, type PlatformOrderRef,
} from "@/lib/payments/platform-settlement";
import { createRunLimiter, DEFAULT_RUN_BUDGET } from "@/lib/payments/platform-reconcile-core";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!platformProviderConfig()) return NextResponse.json({ error: "Platform payment provider is not configured" }, { status: 503 });

  const maxOrders = int(process.env.RECONCILE_MAX_ORDERS, DEFAULT_RUN_BUDGET.maxCalls);
  const perSchool = int(process.env.RECONCILE_PER_SCHOOL, 3);
  const limiter = createRunLimiter({ ...DEFAULT_RUN_BUDGET, maxCalls: maxOrders });

  // 🟢 PERMANENT FIX: Explicitly log errors instead of suppressing them
  try {
    await withSettlementRole((c) => c.query("select public.cleanup_settlement_tokens()"));
  } catch (cleanupError) {
    console.error("[platform-reconcile] cleanup settlement tokens failed", (cleanupError as Error).message);
    return NextResponse.json({ error: "Platform cleanup failed" }, { status: 500 });
  }

  const claimed = await withSettlementRole((c) =>
    c.query<PlatformOrderRef & { status: string; check_attempts: number }>(
      "select * from public.claim_platform_orders_for_reconciliation($1,$2)", [maxOrders, perSchool],
    ),
  ).then((r) => r.rows);

  const tally = { claimed: claimed.length, settled: 0, already_paid: 0, needs_review: 0, failed: 0, pending: 0, errors: 0, deferred: 0 };
  for (const order of claimed) {
    if (!(await limiter.acquire())) { tally.deferred++; continue; }
    try {
      const r = await reconcilePlatformOrder(order, "cron");
      if (r.state === "settled") tally.settled++;
      else if (r.state === "already_paid") tally.already_paid++;
      else if (r.state === "needs_review") tally.needs_review++;
      else if (r.state === "failed") tally.failed++;
      else if (r.state === "pending") tally.pending++;
      else tally.errors++;
    } catch (e) {
      tally.errors++;
      console.error("[platform-reconcile] order failed", order.order_id, (e as Error).message);
    }
  }
  return NextResponse.json(tally);
}