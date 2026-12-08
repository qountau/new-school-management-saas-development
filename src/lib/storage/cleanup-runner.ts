import { findCleanupCandidates,type StoredObject } from "./cleanup-core";

type Deletion={id:string;school_id:string;storage_path:string};
type Page={objects:StoredObject[];nextToken?:string};
export type CleanupCounts={scanned:number;references:number;orphans:number;deleted:number;failures:number;deletionRetries:number};
export type CleanupDependencies={
  acquireLease:()=>Promise<string|null>; releaseLease:(token:string)=>Promise<void>;
  startRun:(counts:CleanupCounts)=>Promise<number>; finishRun:(id:number,counts:CleanupCounts,status:"completed"|"partial"|"failed")=>Promise<void>;
  peekDeletions:(limit:number)=>Promise<Deletion[]>; claimDeletions:(limit:number)=>Promise<Deletion[]>; finishDeletion:(id:string,success:boolean,error:string|null)=>Promise<void>;
  getCursor:()=>Promise<string|null>; advanceCursor:(token:string|null,scanned:number)=>Promise<void>;
  listPage:(token?:string)=>Promise<Page>; referencedPaths:(keys:string[])=>Promise<string[]>; remove:(key:string)=>Promise<void>;
};

/**
 * How long the whole sweep may take before it stops starting new work.
 *
 * MEASURED (S5-C1-02): against a bucket that accepts the connection but never answers, one
 * `remove()` costs ~24 s (the S3 client's 8 s request timeout x 3 attempts). A sweep claims 20
 * queued deletions and calls `remove()` once each, SERIALLY, so one provider outage made a single
 * run take ~480 s. The route's `maxDuration` is 60 s, so the platform killed the process mid-sweep:
 * the run row stayed `running` forever, the lease stayed held for its 120 s, and because nothing
 * ever marks that row finished, the health check (`status = 'running'` is treated as in progress)
 * reported a dead sweep as a healthy one. The queue itself was never lost -- `deletion_attempts`
 * is capped at 10 and rows return to `failed` for the next run -- but the worker died silently
 * instead of parking the job, which is what this fixes.
 *
 * The budget is deliberately below the route's maxDuration so the run always gets to write its own
 * final status. Work that does not fit is left `pending`; the next run claims it again.
 */
// Worst case is budget + ONE slow provider call, because the check happens between calls:
// 12 s + 24 s = 36 s, inside the route's 60 s with room to write the final status and release the
// lease. MEASURED with earlier settings: 40 s gave 72 s end to end (the deletion loop plus a
// listing that ran after the budget), and the platform killed the process -- exactly the hang this
// fixes. The loop is conservative on purpose: a provider answering in normal time is bounded by
// the request timeout, not by this.
export const DEFAULT_TIME_BUDGET_MS=12_000;

type RunOptions={timeBudgetMs?:number;now?:()=>number};

/** A dry run is deliberately read-only: no lease, run audit, queue claim/finalize, delete, or cursor write. */
export async function executeCleanup(deps:CleanupDependencies,dryRun:boolean,graceHours:number,options:RunOptions={}){
  const counts:CleanupCounts={scanned:0,references:0,orphans:0,deleted:0,failures:0,deletionRetries:0};
  const budget=options.timeBudgetMs??DEFAULT_TIME_BUDGET_MS;const now=options.now??Date.now;
  const started=now();
  // True when the sweep stopped early because the budget ran out. The run is then reported as
  // `partial` (never `completed`): it did real work and it did not finish, and those are two
  // different things an operator needs to be able to tell apart.
  let outOfTime=false;
  let lease:string|null=null;let runId:number|null=null;
  try{
    if(!dryRun){lease=await deps.acquireLease();if(!lease)return{skipped:true,counts,hasMore:false,runId:null};runId=await deps.startRun(counts);}
    const deletions=dryRun?await deps.peekDeletions(20):await deps.claimDeletions(20);counts.deletionRetries=deletions.length;
    if(!dryRun)for(const item of deletions){
      if(now()-started>budget){outOfTime=true;break;}
      let success=false;let error:string|null=null;try{await deps.remove(item.storage_path);success=true;}catch(e){error=(e as {name?:string}).name??"storage-error";counts.failures++;}
      await deps.finishDeletion(item.id,success,error);
    }
    // The listing is itself a provider call and can cost the same ~24 s, so it gets the same
    // treatment: if the budget is gone, do not start it. A run that stops here is still `partial`
    // and still writes its status, which is the whole point.
    if(!dryRun&&now()-started>budget)outOfTime=true;
    let page:Page={objects:[]};
    if(!outOfTime){
      const cursor=await deps.getCursor();page=await deps.listPage(cursor??undefined);counts.scanned=page.objects.length;
    }
    if(outOfTime)
      {if(!dryRun){await deps.finishRun(runId!,counts,"partial");}return{skipped:false,counts,hasMore:true,runId,outOfTime:true};}
    const keys=page.objects.map((o)=>o.key);const refs=keys.length?await deps.referencedPaths(keys):[];counts.references=refs.length;
    const orphans=findCleanupCandidates(page.objects,new Set(refs),graceHours);counts.orphans=orphans.length;
    if(!dryRun)for(const orphan of orphans){try{await deps.remove(orphan.key);counts.deleted++;}catch{counts.failures++;}}
    if(!dryRun){await deps.advanceCursor(page.nextToken??null,page.objects.length);await deps.finishRun(runId!,counts,(counts.failures||outOfTime)?"partial":"completed");}
    return{skipped:false,counts,hasMore:Boolean(page.nextToken),runId,outOfTime};
  }catch(error){if(!dryRun&&runId!==null){counts.failures++;await deps.finishRun(runId,counts,"failed").catch(()=>undefined);}throw error;}
  finally{if(!dryRun&&lease)await deps.releaseLease(lease).catch(()=>undefined);}
}
