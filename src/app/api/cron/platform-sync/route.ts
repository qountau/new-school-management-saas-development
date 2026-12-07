import { NextRequest, NextResponse } from "next/server";
import { bearerMatches } from "@/lib/payments/bearer";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import {
  reconcilePlatformOrder,
  platformProviderConfig,
  withSettlementRole,
  type PlatformOrderRef,
} from "@/lib/payments/platform-settlement";
import {
  createRunLimiter,
  DEFAULT_RUN_BUDGET,
  reconciliationErrorCategory,
} from "@/lib/payments/platform-reconcile-core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);

/**
 * Platform payment RECONCILIATION WORKER.
 *
 * The provider's MNO checkout has no callback URL, so correctness must never
 * depend on the customer's browser staying open. This worker runs every
 * five minutes through GitHub Actions, with a daily Vercel fallback, and:
 *
 *  - CLAIMS due orders with FOR UPDATE SKIP LOCKED + a lease, so overlapping
 *    runs never process the same order and a crashed run self-heals;
 *  - is FAIR: round-robin across schools (RECONCILE_PER_SCHOOL per run), oldest
 *    due first, so one school's backlog cannot starve the others;
 *  - has a RETRY POLICY in the database (30s -> 1m -> 2m -> 5m -> 15m backoff);
 *  - is RATE LIMITED: <= RECONCILE_MAX_ORDERS provider calls, >= 250ms apart,
 *    and a 45s wall-clock budget per run;
 *  - after the 30-minute payment window it closes unpaid orders only after the
 *    PROVIDER confirmed no payment, then keeps checking 24h so a late success
 *    lands in the unmatched-payments review queue (docs/finance/LATE_PAYMENT_POLICY.md).
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!platformProviderConfig()) return NextResponse.json({ error: "Platform payment provider is not configured" }, { status: 503 });

  const maxOrders = int(process.env.RECONCILE_MAX_ORDERS, DEFAULT_RUN_BUDGET.maxCalls);
  const perSchool = int(process.env.RECONCILE_PER_SCHOOL, 3);
  const limiter = createRunLimiter({ ...DEFAULT_RUN_BUDGET, maxCalls: maxOrders });

  // S2-024: token cleanup is housekeeping and is INDEPENDENT of reconciling
  // money. Failing the whole run here meant a cleanup error (a lock, a transient
  // failure on the token table) stopped every pending settlement from being
  // reconciled -- the same "unrelated concern kills the money path" class as
  // S2-021/S2-022, but at the route level. Cleanup failure is logged and reported
  // in the tally; reconciliation proceeds regardless.
  let cleanupOk = true;
  try {
    // PERMANENT FIX: Using withSettlementRole instead of raw pool.query
    // PERMANENT FIX: Removed .catch(() => undefined) to prevent silent failures
    await withSettlementRole((c) =>
      c.query("select public.cleanup_settlement_tokens()")
    );
  } catch (cleanupError) {
    cleanupOk = false;
    logWorkerFailure("platform-sync-cleanup", cleanupError);
  }

  const claimed = await withSettlementRole((c) =>
    c.query<PlatformOrderRef & { status: string; check_attempts: number }>(
      "select * from public.claim_platform_orders_for_reconciliation($1,$2)", [maxOrders, perSchool],
    ),
  ).then((r) => r.rows);

  const tally = { claimed: claimed.length, settled: 0, already_paid: 0, needs_review: 0, failed: 0, pending: 0, errors: 0, deferred: 0, cleanup_failed: !cleanupOk };

  // S5-11: report the run itself, counts only. The record is written on its own connection by
  // the wrapper, so it survives the failure path below rather than rolling back with it.
  return recordJobRun("platform-sync", async () => {

    for (const order of claimed) {
      if (!(await limiter.acquire())) { tally.deferred++; continue; }   // lease expires; picked up next run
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
        console.error("[platform-reconcile] order failed", { category: reconciliationErrorCategory(e) });
      }
    }

    return tally;
  }).then((t) => NextResponse.json(t));
}