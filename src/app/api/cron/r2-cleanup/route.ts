import { NextRequest,NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { bearerMatches } from "@/lib/payments/bearer";
import {logWorkerFailure} from "@/lib/worker-error";
import { executeCleanup,type CleanupCounts,type CleanupDependencies } from "@/lib/storage/cleanup-runner";
import { parseGraceHours,MIN_CLEANUP_GRACE_HOURS,MAX_CLEANUP_GRACE_HOURS } from "@/lib/storage/cleanup-core";
import { storage } from "@/lib/storage/r2";

export const dynamic="force-dynamic";export const runtime="nodejs";export const maxDuration=60;const JOB="r2-cleanup";
async function maintenanceRows<T>(client:PoolClient,sql:string,params:unknown[]=[],readOnly=false):Promise<T[]>{await client.query(readOnly?"begin read only":"begin");try{await client.query("set local role maintenance_service");const r=await client.query<T&Record<string,unknown>>(sql,params);await client.query("commit");return r.rows as T[];}catch(e){await client.query("rollback").catch(()=>undefined);throw e;}}
const value=async<T>(client:PoolClient,sql:string,params:unknown[]=[])=>(await maintenanceRows<{value:T}>(client,sql,params))[0]?.value??null;
const readonlyValue=async<T>(client:PoolClient,sql:string,params:unknown[]=[])=>(await maintenanceRows<{value:T}>(client,sql,params,true))[0]?.value??null;
async function record(client:PoolClient,id:number|null,dry:boolean,grace:number,c:CleanupCounts,status:string){const result=await value<string>(client,"select public.record_storage_cleanup_run($1,$2,$3,$4,$5,$6,$7,$8,$9) as value",[id,dry,grace,c.scanned,c.references,c.orphans,c.deleted,c.failures,status]);if(!result)throw new Error("cleanup audit unavailable");return Number(result);}

function dependencies(client:PoolClient,grace:number):CleanupDependencies{return{
 acquireLease:()=>value<string>(client,"select public.try_acquire_worker_lease($1,$2) as value",[JOB,120]),
 releaseLease:async(token)=>{await value(client,"select public.release_worker_lease($1,$2::uuid) as value",[JOB,token]);},
 startRun:(c)=>record(client,null,false,grace,c,"running"),finishRun:async(id,c,status)=>{await record(client,id,false,grace,c,status);},
 peekDeletions:(limit)=>maintenanceRows(client,"select * from public.peek_file_deletions($1)",[limit],true),claimDeletions:(limit)=>maintenanceRows(client,"select * from public.claim_file_deletions($1)",[limit]),
 finishDeletion:async(id,success,error)=>{await maintenanceRows(client,"select public.finish_file_deletion_worker($1,$2,$3)",[id,success,error]);},
 getCursor:async()=>(await readonlyValue<string>(client,"select public.storage_cleanup_cursor($1) as value",[JOB]))??null,
 advanceCursor:async(token,scanned)=>{await maintenanceRows(client,"select public.advance_storage_cleanup_cursor($1,$2,$3)",[JOB,token,scanned]);},
 listPage:(token)=>storage.listPage({prefix:"uploads/",continuationToken:token,maxKeys:500}),
 referencedPaths:async(keys)=>(await maintenanceRows<{storage_path:string}>(client,"select * from public.storage_referenced_paths($1::text[])",[keys],true)).map((r)=>r.storage_path),
 remove:(key)=>storage.remove(key),
};}

async function handle(req:NextRequest){const secret=process.env.CRON_SECRET;if(!secret)return NextResponse.json({error:"Cron unavailable"},{status:503});if(!bearerMatches(req.headers.get("authorization"),secret))return NextResponse.json({error:"Unauthorized"},{status:401});
 const dryRun=req.nextUrl.searchParams.get("dry_run")==="true";const grace=parseGraceHours(req.nextUrl.searchParams.get("grace_hours"));if(grace===null)return NextResponse.json({error:`grace_hours must be between ${MIN_CLEANUP_GRACE_HOURS} and ${MAX_CLEANUP_GRACE_HOURS}`},{status:400});
 const client=await pool.connect();try{const result=await executeCleanup(dependencies(client,grace),dryRun,grace);if(result.skipped)return NextResponse.json({success:true,skipped:true,reason:"cleanup-already-running"});const c=result.counts;return NextResponse.json({success:c.failures===0,dry_run:dryRun,objects_scanned:c.scanned,references_found:c.references,orphans_found:c.orphans,[dryRun?"objects_would_delete":"objects_deleted"]:dryRun?c.orphans:c.deleted,failures:c.failures,deletion_retries:dryRun?0:c.deletionRetries,retryable_deletions_found:dryRun?c.deletionRetries:undefined,grace_period_hours:grace,has_more:result.hasMore,run_id:result.runId},{status:c.failures?207:200});}
 catch(e){logWorkerFailure("r2-cleanup",e);return NextResponse.json({error:"Cleanup failed"},{status:500});}finally{client.release();}}
export async function GET(req:NextRequest){return handle(req);}export async function POST(req:NextRequest){return handle(req);}
