import { NextRequest,NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { authorizeCron } from "@/lib/cron/auth";
import {logWorkerFailure} from "@/lib/worker-error";
import { executeCleanup,type CleanupCounts,type CleanupDependencies } from "@/lib/storage/cleanup-runner";
import { parseGraceHours,MIN_CLEANUP_GRACE_HOURS,MAX_CLEANUP_GRACE_HOURS } from "@/lib/storage/cleanup-core";
import { storage } from "@/lib/storage/r2";

export const dynamic="force-dynamic";export const runtime="nodejs";export const maxDuration=60;const JOB="r2-cleanup";
async function maintenanceRows<T>(client:PoolClient,sql:string,params:unknown[]=[],readOnly=false):Promise<T[]>{await client.query(readOnly?"begin read only":"begin");try{await client.query("set local role maintenance_service");const r=await client.query<T&Record<string,unknown>>(sql,params);await client.query("commit");return r.rows as T[];}catch(e){await client.query("rollback").catch(()=>undefined);throw e;}}
const value=async<T>(client:PoolClient,sql:string,params:unknown[]=[])=>(await maintenanceRows<{value:T}>(client,sql,params))[0]?.value??null;
const readonlyValue=async<T>(client:PoolClient,sql:string,params:unknown[]=[])=>(await maintenanceRows<{value:T}>(client,sql,params,true))[0]?.value??null;
async function record(client:PoolClient,id:number|null,dry:boolean,grace:number,c:CleanupCounts,status:string){const result=await value<string>(client,"select public.record_storage_cleanup_run($1,$2,$3,$4,$5,$6,$7,$8,$9) as value",[id,dry,grace,c.scanned,c.references,c.orphans,c.deleted,c.failures,status]);if(!result)throw new Error("cleanup audit unavailable");return Number(result);}

function dependencies(client:PoolClient,grace:number,dryRun:boolean):CleanupDependencies{return{
 acquireLease:()=>value<string>(client,"select public.try_acquire_worker_lease($1,$2) as value",[JOB,120]),
 releaseLease:async(token)=>{await value(client,"select public.release_worker_lease($1,$2::uuid) as value",[JOB,token]);},
 // The audit row must say what actually ran. These were hardcoded `false`, so EVERY run —
 // including the dry runs — was recorded as a live delete sweep, and storage_cleanup_runs could
 // not be used to answer "did a dry run happen, or a real one?" (C12-01).
 startRun:(c)=>record(client,null,dryRun,grace,c,"running"),finishRun:async(id,c,status)=>{await record(client,id,dryRun,grace,c,status);},
 peekDeletions:(limit)=>maintenanceRows(client,"select * from public.peek_file_deletions($1)",[limit],true),claimDeletions:(limit)=>maintenanceRows(client,"select * from public.claim_file_deletions($1)",[limit]),
 finishDeletion:async(id,success,error)=>{await maintenanceRows(client,"select public.finish_file_deletion_worker($1,$2,$3)",[id,success,error]);},
 getCursor:async()=>(await readonlyValue<string>(client,"select public.storage_cleanup_cursor($1) as value",[JOB]))??null,
 advanceCursor:async(token,scanned)=>{await maintenanceRows(client,"select public.advance_storage_cleanup_cursor($1,$2,$3)",[JOB,token,scanned]);},
 listPage:(token)=>storage.listPage({prefix:"uploads/",continuationToken:token,maxKeys:500}),
 referencedPaths:async(keys)=>(await maintenanceRows<{storage_path:string}>(client,"select * from public.storage_referenced_paths($1::text[])",[keys],true)).map((r)=>r.storage_path),
 remove:(key)=>storage.remove(key),
};}

async function handle(req:NextRequest){
 // S5-14 fixed this for the other nine routes but not for this one: it kept its own two-line
 // auth, which never checked the secret's LENGTH, so CRON_SECRET=guessable15char authenticated a
 // live delete sweep. Measured: with a 15-character secret this route reached storage, took the
 // worker lease and opened a cleanup run row. Every scheduled route now shares one guard, which
 // treats a short secret as a misconfiguration (503, fail closed) rather than as a credential.
 const auth=authorizeCron(req);if(!auth.ok)return NextResponse.json({error:auth.error},{status:auth.status});
 // A dry run is the default, and a LIVE sweep must be a POST — the same contract as
 // /api/cron/retention (C5-01), which this route never received when that defect was fixed.
 // MEASURED (C12-01, cycle 12): GET /api/cron/r2-cleanup with no query string recorded
 // storage_cleanup_runs.dry_run = false, i.e. a live delete sweep. vercel.json schedules this
 // job with a GET and Vercel re-invokes the same URL after a timeout, so the scheduler's
 // DEFAULT path was a destructive delete that a retry repeats. A GET can now only report.
 const isPost=req.method==="POST";const wantsLive=req.nextUrl.searchParams.get("dry_run")==="false";
 const dryRun=!(wantsLive&&isPost);const grace=parseGraceHours(req.nextUrl.searchParams.get("grace_hours"));if(grace===null)return NextResponse.json({error:`grace_hours must be between ${MIN_CLEANUP_GRACE_HOURS} and ${MAX_CLEANUP_GRACE_HOURS}`},{status:400});
 const client=await pool.connect();try{const result=await executeCleanup(dependencies(client,grace,dryRun),dryRun,grace);if(result.skipped)return NextResponse.json({success:true,skipped:true,reason:"cleanup-already-running"});const c=result.counts;return NextResponse.json({success:c.failures===0,dry_run:dryRun,objects_scanned:c.scanned,references_found:c.references,orphans_found:c.orphans,[dryRun?"objects_would_delete":"objects_deleted"]:dryRun?c.orphans:c.deleted,failures:c.failures,deletion_retries:dryRun?0:c.deletionRetries,retryable_deletions_found:dryRun?c.deletionRetries:undefined,grace_period_hours:grace,has_more:result.hasMore,run_id:result.runId,
 // S5-C1-02: an honest report when the time budget stopped the sweep early. The remaining
 // work stays queued; saying nothing here is how a permanently-degraded job looked healthy.
 out_of_time:result.outOfTime,...(wantsLive&&!isPost?{ignored:"dry_run=false is only honoured on POST"}:{})},{status:c.failures?207:200});}
 catch(e){logWorkerFailure("r2-cleanup",e);return NextResponse.json({error:"Cleanup failed"},{status:500});}finally{client.release();}}
export async function GET(req:NextRequest){return handle(req);}export async function POST(req:NextRequest){return handle(req);}
