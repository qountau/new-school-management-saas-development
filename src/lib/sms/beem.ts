// Beem Africa SMS client (server-only). Provider acceptance is not handset delivery.
import "server-only";
import {type BeemSmsConfig} from "./config";
import {classifyBeemResponse} from "./beem-response";
export {beemSmsConfig,smsDispatchEnabled} from "./config";

const BASE_URL="https://apisms.beem.africa";
const TIMEOUT_MS=15_000;
export type BeemSendResult={requestId:string;outcome:"accepted"};
export class BeemSmsError extends Error{constructor(public readonly outcome:"rejected"|"ambiguous",message:string){super(message);this.name="BeemSmsError";}}

export async function beemSendSms(cfg:BeemSmsConfig,input:{to:string;message:string;clientId:string}):Promise<BeemSendResult>{
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),TIMEOUT_MS);
 try{
  const res=await fetch(`${BASE_URL}/v1/send`,{method:"POST",signal:controller.signal,headers:{"content-type":"application/json",authorization:`Basic ${Buffer.from(`${cfg.apiKey}:${cfg.secretKey}`).toString("base64")}`},body:JSON.stringify({source_addr:cfg.senderId,schedule_time:"",encoding:/[^\u0000-\u007F]/.test(input.message)?8:0,message:input.message.slice(0,600),recipients:[{recipient_id:input.clientId,dest_addr:input.to}]})});
  const classified=classifyBeemResponse(res.status,await res.text());
  if(classified.outcome==="accepted"&&classified.requestId)return{outcome:"accepted",requestId:classified.requestId};
  const failure=classified.outcome==="rejected"?"rejected":"ambiguous";
  throw new BeemSmsError(failure,failure==="rejected"?"Beem rejected the request":"Beem response outcome is unknown");
 }catch(error){
  if(error instanceof BeemSmsError)throw error;
  throw new BeemSmsError("ambiguous",error instanceof Error&&error.name==="AbortError"?"Beem request timed out":"Beem transport outcome is unknown");
 }finally{clearTimeout(timer);}
}
