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

/** A dry run is deliberately read-only: no lease, run audit, queue claim/finalize, delete, or cursor write. */
export async function executeCleanup(deps:CleanupDependencies,dryRun:boolean,graceHours:number){
  const counts:CleanupCounts={scanned:0,references:0,orphans:0,deleted:0,failures:0,deletionRetries:0};
  let lease:string|null=null;let runId:number|null=null;
  try{
    if(!dryRun){lease=await deps.acquireLease();if(!lease)return{skipped:true,counts,hasMore:false,runId:null};runId=await deps.startRun(counts);}
    const deletions=dryRun?await deps.peekDeletions(20):await deps.claimDeletions(20);counts.deletionRetries=deletions.length;
    if(!dryRun)for(const item of deletions){let success=false;let error:string|null=null;try{await deps.remove(item.storage_path);success=true;}catch(e){error=(e as {name?:string}).name??"storage-error";counts.failures++;}await deps.finishDeletion(item.id,success,error);}
    const cursor=await deps.getCursor();const page=await deps.listPage(cursor??undefined);counts.scanned=page.objects.length;
    const keys=page.objects.map((o)=>o.key);const refs=keys.length?await deps.referencedPaths(keys):[];counts.references=refs.length;
    const orphans=findCleanupCandidates(page.objects,new Set(refs),graceHours);counts.orphans=orphans.length;
    if(!dryRun)for(const orphan of orphans){try{await deps.remove(orphan.key);counts.deleted++;}catch{counts.failures++;}}
    if(!dryRun){await deps.advanceCursor(page.nextToken??null,page.objects.length);await deps.finishRun(runId!,counts,counts.failures?"partial":"completed");}
    return{skipped:false,counts,hasMore:Boolean(page.nextToken),runId};
  }catch(error){if(!dryRun&&runId!==null){counts.failures++;await deps.finishRun(runId,counts,"failed").catch(()=>undefined);}throw error;}
  finally{if(!dryRun&&lease)await deps.releaseLease(lease).catch(()=>undefined);}
}
