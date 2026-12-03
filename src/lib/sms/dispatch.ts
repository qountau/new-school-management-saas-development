import "server-only";
import type {PoolClient} from "pg";
import {withWorkerRole} from "@/lib/worker-db";
import {toInternationalDigits} from "@/lib/phone";
import {BeemSmsError,beemSendSms,beemSmsConfig,smsDispatchEnabled} from "./beem";
import {executeSmsProviderAttempt,SmsOutcomePersistenceError} from "./provider-attempt";

export type SmsDispatchSummary={enabled:boolean;scanned:number;accepted:number;failed:number;ambiguous:number;skipped:number;recovered:number;missingPhone:number;invalidPhone:number};
type Claimed={id:string;school_id:string;guardian_id:string|null;student_id:string|null;body:string;phone:string;recipient_name:string;claim_token:string};
type Outcome="accepted"|"failed"|"ambiguous"|"missing"|"invalid";
const MAX_BATCH_SIZE=15,CONCURRENCY=3;

export function smsDispatchConfigured():boolean{return smsDispatchEnabled()&&beemSmsConfig()!==null;}
const smsDb=<T>(fn:(client:PoolClient)=>Promise<T>)=>withWorkerRole("sms_service",fn);

async function report(id:string,claim:string,outcome:"accepted"|"rejected"|"ambiguous",note:string|null,providerId:string|null=null){
  await smsDb(db=>db.query("select public.report_sms_delivery_owned($1,$2,$3,$4,$5)",[id,claim,outcome,note,providerId]));
}

async function processMessage(cfg:NonNullable<ReturnType<typeof beemSmsConfig>>,m:Claimed):Promise<Outcome>{
  if(!m.phone?.trim()){
    await report(m.id,m.claim_token,"rejected","Recipient phone is unavailable");
    return"missing";
  }
  const digits=toInternationalDigits(m.phone);
  if(!digits){
    await report(m.id,m.claim_token,"rejected","Recipient phone format is invalid");
    return"invalid";
  }
  const began=(await smsDb(db=>db.query<{ok:boolean}>("select public.begin_sms_delivery($1,$2) ok",[m.id,m.claim_token]))).rows[0]?.ok;
  if(!began)throw new Error("SMS claim ownership was lost before delivery");
  try{
    const outcome=await executeSmsProviderAttempt({
      send:()=>beemSendSms(cfg,{to:digits,message:m.body,clientId:m.id}),
      classify:error=>error instanceof BeemSmsError?error.outcome:"ambiguous",
      persist:outcome=>report(m.id,m.claim_token,outcome.state,outcome.state==="accepted"?null:outcome.state==="ambiguous"?"provider-outcome-unknown":"provider-rejected",outcome.providerId),
    });
    if(outcome.state==="accepted")return"accepted";
    console.error("[sms] dispatch failed",{messageId:m.id,category:outcome.state==="ambiguous"?"provider-outcome-unknown":"provider-rejected"});
    return outcome.state==="ambiguous"?"ambiguous":"failed";
  }catch(error){
    if(error instanceof SmsOutcomePersistenceError)console.error("[sms] result reporting failed",{messageId:m.id,category:"database-report-failed",providerOutcome:error.providerOutcome.state});
    throw error;
  }
}

async function bounded<T,R>(items:T[],limit:number,fn:(item:T)=>Promise<R>):Promise<PromiseSettledResult<R>[]>{
  const results:Array<PromiseSettledResult<R>>=new Array(items.length);let next=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(true){const index=next++;if(index>=items.length)return;
      try{results[index]={status:"fulfilled",value:await fn(items[index])};}
      catch(reason){results[index]={status:"rejected",reason};}
    }
  }));
  return results;
}

export async function dispatchSmsOutbox(max=Number(process.env.SMS_DISPATCH_LIMIT??15)):Promise<SmsDispatchSummary>{
  const cfg=beemSmsConfig();
  if(!smsDispatchEnabled())return{enabled:false,scanned:0,accepted:0,failed:0,ambiguous:0,skipped:0,recovered:0,missingPhone:0,invalidPhone:0};
  if(!cfg)throw new Error("Beem SMS credentials are not configured (BEEM_API_KEY, BEEM_SECRET_KEY, BEEM_SENDER_ID)");
  const cap=Math.min(Math.max(Math.floor(Number.isFinite(max)?max:15),1),MAX_BATCH_SIZE);
  const recovered=(await smsDb(db=>db.query<{recover_stale_sms:number}>("select public.recover_stale_sms(30,3) as recover_stale_sms"))).rows[0]?.recover_stale_sms??0;
  const claimed=(await smsDb(db=>db.query<Claimed>("select id,school_id,guardian_id,student_id,body,phone,recipient_name,claim_token from public.claim_sms_outbox($1)",[cap]))).rows;
  const settled=await bounded(claimed,CONCURRENCY,m=>processMessage(cfg,m));
  let accepted=0,failed=0,ambiguous=0,missingPhone=0,invalidPhone=0;
  for(const result of settled){
    if(result.status==="rejected"){failed++;console.error("[sms] result reporting failed",{category:"database-report-failed"});continue;}
    if(result.value==="accepted")accepted++;else if(result.value==="ambiguous")ambiguous++;else{failed++;if(result.value==="missing")missingPhone++;if(result.value==="invalid")invalidPhone++;}
  }
  return{enabled:true,scanned:claimed.length,accepted,failed,ambiguous,skipped:0,recovered,missingPhone,invalidPhone};
}

export async function sendTransactionalSms(to:string,message:string,clientId:string):Promise<{ok:boolean;detail?:string}>{
  const cfg=beemSmsConfig();if(!cfg)return{ok:false,detail:"Beem SMS is not configured"};
  const digits=toInternationalDigits(to);if(!digits)return{ok:false,detail:"Invalid phone number"};
  try{await beemSendSms(cfg,{to:digits,message,clientId});return{ok:true};}
  catch{console.error("[sms] transactional send failed",{category:"provider-send-failed"});return{ok:false,detail:"SMS send failed"};}
}

export async function sendSetupLinkSms(userId:string,link:string):Promise<{ok:boolean;detail?:string}>{
  const row=(await smsDb(db=>db.query<{phone:string|null;full_name:string|null}>("select * from public.sms_setup_recipient($1)",[userId]))).rows[0];
  if(!row?.phone)return{ok:false,detail:"No owner phone number saved; send the link manually."};
  return sendTransactionalSms(row.phone,`Karibu ShuleDesk${row.full_name?` ${row.full_name.split(" ")[0]}`:""}. Set your password here (one-time link, valid 72 hours): ${link}`,`setup-${userId}`);
}
