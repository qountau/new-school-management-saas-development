import { NextRequest, NextResponse } from "next/server";
import {logWorkerFailure} from "@/lib/worker-error";
import {recordJobRun} from "@/lib/ops/job-run";
import { bearerMatches } from "@/lib/payments/bearer";
import { asPlatformAdmin } from "@/lib/cron/platform-admin";
import {authorizeCron} from "@/lib/cron/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/** Daily SaaS renewal invoicing; each school renews in ITS persisted billing cycle (monthly/quarterly/annual). */
export async function GET(req: NextRequest) {
  const auth = authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  
  try {
    const r = await recordJobRun("platform-renewals", () => asPlatformAdmin(async (c, asWorker) => {
      // S5-C2-01: BOTH statements are worker contracts, and both must run under the worker
      // role while carrying the automation actor's identity claim.
      //
      // mark_lapsed_subscriptions_past_due() was being called in the APPLICATION role, where
      // it is deliberately not granted (the worker lockdown suite requires that every worker
      // RPC be unreachable from `authenticated`, so that a compromised app user cannot advance
      // the platform's dunning clock). It therefore raised 42501 on every scheduled run and
      // the route answered a bare 500: no subscription was ever marked past due by the sweep.
      // 20261203000050 fixed run_subscription_renewals for exactly this reason and recorded
      // this call as "reachable" without running it.
      //
      // The grant stays where the lockdown expects it (maintenance_service only); the route
      // moves to the worker role, which is the shape S2-013 already established for the
      // renewal statement one line below.
      const lapsed = await asWorker("maintenance_service", (db) =>
        db.query<{ n: number }>("select public.mark_lapsed_subscriptions_past_due() as n"),
      );
      const renewals = await asWorker("maintenance_service", (db) =>
        db.query<{ r: unknown }>("select public.run_subscription_renewals() as r"),
      );
      return { lapsed: lapsed.rows[0]?.n ?? 0, renewals: renewals.rows[0]?.r ?? {} };
    }));
    return NextResponse.json(r);
  } catch (e) {
    logWorkerFailure("platform-renewals",e);
    // S5-C2-01: a missing platform administrator is a DEPLOYMENT state, not a failed run, and an
    // operator acts on it differently -- this is the distinction every other scheduled route
    // already makes ("SMS dispatch is not configured" 503). Before this, a sweep that could not
    // even start its first statement answered a bare 500 on every scheduled run for weeks and
    // nobody could tell that from "the renewal job is broken".
    const code = (e as { code?: string }).code;
    const sqlstate = code ?? (e as { cause?: { code?: string } }).cause?.code;
    const notConfigured =
      (e instanceof Error && /platform administrator is configured/i.test(e.message)) ||
      sqlstate === "42501" ||
      sqlstate === "42703";
    if (notConfigured) {
      return NextResponse.json(
        { error: "Renewal sweep is not available in this deployment", category: "platform-actor-unavailable" },
        { status: 503 },
      );
    }
    return NextResponse.json({ error: "Renewal run failed" }, { status: 500 });
  }
}