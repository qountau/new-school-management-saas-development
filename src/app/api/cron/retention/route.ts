import { NextRequest, NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";
import { logWorkerFailure } from "@/lib/worker-error";
import { executeRetention, retentionSteps, type RetentionSql } from "@/lib/retention/core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const JOB = "retention";

async function serviceRows<T>(client: PoolClient, sql: string, params: unknown[] = [], readOnly = false): Promise<T[]> {
  await client.query(readOnly ? "begin read only" : "begin");
  try {
    await client.query("set local role maintenance_service");
    const r = await client.query<T & Record<string, unknown>>(sql, params);
    await client.query("commit");
    return r.rows as T[];
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  }
}

/** Bound to ONE client, so two concurrent cron ticks can never share a connection. */
function sqlFor(client: PoolClient): RetentionSql {
  return {
    value: async <T>(text: string, params: unknown[] = []) =>
      (await serviceRows<{ value: T }>(client, text, params))[0]?.value ?? null,
    rows: async <T>(text: string, params: unknown[] = []) => serviceRows<T>(client, text, params),
  };
}

async function handle(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "Cron unavailable" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // A dry run is the default. Purging is irreversible, so a caller must ask for it — and a
  // live purge must be a POST. MEASURED: with `?dry_run=false` accepted on GET, a cron retry
  // (Vercel re-invokes the same URL after a timeout) would run a second irreversible purge.
  // A GET can only ever report.
  const wantsLive = req.nextUrl.searchParams.get("dry_run") === "false";
  const isPost = req.method === "POST";
  const dryRun = !(wantsLive && isPost);

  const client = await pool.connect();
  try {
    const sql = sqlFor(client);
    const result = await executeRetention(
      {
        acquireLease: async () =>
          (await serviceRows<{ value: string | null }>(client, "select public.try_acquire_worker_lease($1,$2) as value", [JOB, 120]))[0]?.value ?? null,
        releaseLease: async (token) => {
          await serviceRows(client, "select public.release_worker_lease($1,$2::uuid) as value", [JOB, token]);
        },
        startRun: async (job, dry, days) =>
          Number((await serviceRows<{ value: number }>(client, "select public.record_retention_run(null,$1,$2,$3,0,'running') as value", [job, dry, days]))[0]?.value ?? 0),
        finishRun: async (id, rows, status, error) => {
          await serviceRows(client, "select public.record_retention_run($1,null,null,null,$2,$3,$4) as value", [id, rows, status, error ?? null]);
        },
        policyDays: async (key) =>
          Number((await serviceRows<{ value: number }>(client, "select public.retention_retain_days($1) as value", [key], true))[0]?.value ?? 0),
        steps: retentionSteps(sql),
      },
      dryRun,
    );

    if (result.skipped) {
      return NextResponse.json({ success: true, skipped: true, reason: "retention-already-running" });
    }
    const failed = result.perStep.filter((s) => s.error);
    return NextResponse.json(
      {
        success: failed.length === 0,
        dry_run: dryRun,
        [dryRun ? "rows_would_affect" : "rows_affected"]: result.total,
        steps: result.perStep,
        runs: result.runs,
        ...(wantsLive && !isPost ? { ignored: "dry_run=false is only honoured on POST" } : {}),
      },
      { status: failed.length ? 207 : 200 },
    );
  } catch (e) {
    logWorkerFailure(JOB, e);
    return NextResponse.json({ error: "Retention failed" }, { status: 500 });
  } finally {
    client.release();
  }
}

export async function GET(req: NextRequest) {
  // Reporting only: a GET never deletes, whatever the query string says.
  return handle(req);
}
export async function POST(req: NextRequest) {
  return handle(req);
}
