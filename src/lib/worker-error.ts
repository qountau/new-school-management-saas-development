const SAFE_SQLSTATES=new Set(["40001","40P01","55P03","57014","53300","57P01"]);
export type SafeWorkerFailure={worker:string;category:"database-contention"|"database-unavailable"|"timeout"|"internal-failure";sqlstate?:string};
export function workerFailure(worker:string,error:unknown):SafeWorkerFailure{
 const value=error&&typeof error==="object"?error as {code?:unknown;name?:unknown}:{};
 const code=typeof value.code==="string"&&SAFE_SQLSTATES.has(value.code)?value.code:undefined;
 const category=code==="40001"||code==="40P01"||code==="55P03"?"database-contention":code?"database-unavailable":value.name==="AbortError"?"timeout":"internal-failure";
 return{worker,category,...(code?{sqlstate:code}:{})};
}
export function logWorkerFailure(worker:string,error:unknown):void{console.error("[worker] execution failed",workerFailure(worker,error));}
