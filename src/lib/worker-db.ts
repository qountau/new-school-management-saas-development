import "server-only";
import type {PoolClient} from "pg";
import {pool} from "@/db";

export type WorkerRole="maintenance_service"|"settlement_service"|"sms_service";

/** Execute one short database unit under an explicitly allowlisted NOLOGIN role. */
export async function withWorkerRole<T>(role:WorkerRole,fn:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await pool.connect();
  try{
    await client.query("begin");
    await client.query(`set local role ${role}`);
    const result=await fn(client);
    await client.query("commit");
    return result;
  }catch(error){
    await client.query("rollback").catch(()=>undefined);
    throw error;
  }finally{
    client.release();
  }
}
