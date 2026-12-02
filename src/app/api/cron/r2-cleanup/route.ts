import { NextRequest, NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { bearerMatches } from "@/lib/payments/bearer";
import { storage } from "@/lib/storage/r2";
import { pool } from "@/db";
import { findCleanupCandidates, parseGraceHours, MIN_CLEANUP_GRACE_HOURS, MAX_CLEANUP_GRACE_HOURS } from "@/lib/storage/cleanup-core";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const CLEANUP_LEASE = "r2-cleanup";

async function maintenanceRows<T>(client:PoolClient,sql:string,params:unknown[]=[]):Promise<T[]>{
  await client.query("begin");try{await client.query("set local role maintenance_service");const result=await client.query<T&Record<string,unknown>>(sql,params);await client.query("commit");return result.rows as T[];}catch(error){await client.query("rollback").catch(()=>undefined);throw error;}
}
async function leaseCall<T>(client:PoolClient,sql:string,params:unknown[]):Promise<T|null>{return(await maintenanceRows<{value:T}>(client,sql,params))[0]?.value??null;}

type Counts = {
  scanned: number;
  references: number;
  orphans: number;
  deleted: number;
  failures: number;
};

async function recordRun(
  client: PoolClient,
  runId: number | null,
  dryRun: boolean,
  graceHours: number,
  counts: Counts,
  status: "running" | "completed" | "partial" | "failed",
): Promise<number> {
  await client.query("begin");
  try {
    await client.query("set local role maintenance_service");
    const id = (await client.query<{ id: string }>(
      "select public.record_storage_cleanup_run($1,$2,$3,$4,$5,$6,$7,$8,$9) as id",
      [runId, dryRun, graceHours, counts.scanned, counts.references, counts.orphans, counts.deleted, counts.failures, status],
    )).rows[0]?.id;
    await client.query("commit");
    if (!id) throw new Error("Cleanup audit record was not written");
    return Number(id);
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  }
}

async function handle(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = req.nextUrl.searchParams.get("dry_run") === "true";
  const graceHours = parseGraceHours(req.nextUrl.searchParams.get("grace_hours"));
  if (graceHours === null) {
    return NextResponse.json(
      { error: `grace_hours must be between ${MIN_CLEANUP_GRACE_HOURS} and ${MAX_CLEANUP_GRACE_HOURS}` },
      { status: 400 },
    );
  }

  const client = await pool.connect();
  let leaseToken: string | null = null;
  let runId: number | null = null;
  const counts: Counts = { scanned: 0, references: 0, orphans: 0, deleted: 0, failures: 0 };
  try {
    leaseToken = await leaseCall<string>(client,
      "select public.try_acquire_worker_lease($1,$2) as value", [CLEANUP_LEASE, 120]);
    if (!leaseToken) return NextResponse.json({ success: true, skipped: true, reason: "cleanup-already-running" });

    runId = await recordRun(client, null, dryRun, graceHours, counts, "running");

    // Retry a bounded deletion batch before orphan scanning. Metadata remains until R2 confirms deletion.
    const deletions=await maintenanceRows<{id:string;school_id:string;storage_path:string}>(client,"select * from public.claim_file_deletions(20)");
    for(const item of deletions){
      let success=false;let error:string|null=null;
      try{await storage.remove(item.storage_path);success=true;}catch(e){error=(e as {name?:string}).name??"storage-error";counts.failures++;}
      await maintenanceRows(client,"select public.finish_file_deletion_worker($1,$2,$3)",[item.id,success,error]);
    }

    const cursor=(await maintenanceRows<{continuation_token:string|null}>(client,"select public.storage_cleanup_cursor($1) as continuation_token",[CLEANUP_LEASE]))[0];
    const page=await storage.listPage({prefix:"uploads/",continuationToken:cursor?.continuation_token??undefined,maxKeys:500});
    counts.scanned=page.objects.length;
    const keys=page.objects.map((object)=>object.key);
    const refs=keys.length?await maintenanceRows<{storage_path:string}>(client,"select * from public.storage_referenced_paths($1::text[])",[keys]):[];
    const dbPaths=new Set(refs.map((row)=>row.storage_path));counts.references=dbPaths.size;
    const orphans=findCleanupCandidates(page.objects,dbPaths,graceHours);counts.orphans=orphans.length;
    for(const orphan of orphans){if(dryRun)continue;try{await storage.remove(orphan.key);counts.deleted++;}catch(e){counts.failures++;console.error("[r2-cleanup] object deletion failed",(e as {name?:string}).name??"storage-error");}}
    await maintenanceRows(client,"select public.advance_storage_cleanup_cursor($1,$2,$3)",[CLEANUP_LEASE,page.nextToken??null,page.objects.length]);

    const status = counts.failures === 0 ? "completed" : "partial";
    await recordRun(client, runId, dryRun, graceHours, counts, status);
    return NextResponse.json({
      success: counts.failures === 0,
      dry_run: dryRun,
      objects_scanned: counts.scanned,
      references_found: counts.references,
      orphans_found: counts.orphans,
      [dryRun ? "objects_would_delete" : "objects_deleted"]: dryRun ? counts.orphans : counts.deleted,
      failures: counts.failures,
      grace_period_hours: graceHours,
      deletion_retries: deletions.length,
      has_more: Boolean(page.nextToken),
      run_id: runId,
    }, { status: counts.failures === 0 ? 200 : 207 });
  } catch (e) {
    console.error("[r2-cleanup] job failed", (e as { name?: string }).name ?? "error");
    if (runId !== null) {
      counts.failures += 1;
      await recordRun(client, runId, dryRun, graceHours, counts, "failed").catch(() => undefined);
    }
    // Never expose database, object keys, bucket names, or provider errors.
    return NextResponse.json({ error: "Cleanup failed", run_id: runId }, { status: 500 });
  } finally {
    if (leaseToken) await leaseCall(client,
      "select public.release_worker_lease($1,$2::uuid) as value", [CLEANUP_LEASE, leaseToken]).catch(() => undefined);
    client.release();
  }
}

/** Vercel Cron invokes configured routes with GET. */
export async function GET(req: NextRequest) {
  return handle(req);
}

/** Retained for authenticated operator-triggered dry runs. */
export async function POST(req: NextRequest) {
  return handle(req);
}
