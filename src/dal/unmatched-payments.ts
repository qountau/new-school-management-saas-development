import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one,rows,withUser } from "@/lib/db";
import { PAGE_SIZE } from "@/lib/validation";
import { isUuid,need } from "./guard";
export type UnmatchedRow={id:string;order_id:string;invoice_id:string|null;expected_amount:string;expected_currency:string;provider_amount:string|null;provider_currency:string|null;evidence_status:string;gateway_transid:string|null;gateway_reference:string|null;reason:string;status:string;first_seen_at:Date;last_seen_at:Date;seen_count:number;student_name:string|null;admission_number:string|null};
export async function listUnmatchedPayments(ctx:SchoolCtx,page:number,status="pending_review"){
  need(ctx,["finance.view","finance.record_payment"]);const selected=["pending_review","applied","refund_required","dismissed"].includes(status)?status:"pending_review";
  return withUser(ctx.userId,async(db)=>({
    total:(await one<{n:number}>(db,"select count(*)::int n from public.unmatched_payments where school_id=$1 and domain='school_fee' and status=$2",[ctx.schoolId,selected]))?.n??0,
    list:await rows<UnmatchedRow>(db,`select u.id,u.order_id,u.invoice_id,coalesce(u.expected_amount,u.amount)::text expected_amount,coalesce(u.expected_currency,u.currency) expected_currency,u.provider_amount::text,u.provider_currency,
      u.evidence_status,u.gateway_transid,u.gateway_reference,u.reason,u.status,u.first_seen_at,u.last_seen_at,u.seen_count,
      case when s.id is null then null else s.first_name||' '||s.last_name end student_name,s.admission_number
      from public.unmatched_payments u left join public.invoices i on i.school_id=u.school_id and i.id=u.invoice_id
      left join public.students s on s.school_id=i.school_id and s.id=i.student_id
      where u.school_id=$1 and u.domain='school_fee' and u.status=$2 order by u.last_seen_at desc,u.id limit ${PAGE_SIZE} offset ${(page-1)*PAGE_SIZE}`,[ctx.schoolId,selected]),
  }));
}
export async function unmatchedPaymentDetail(ctx:SchoolCtx,id:string){
  need(ctx,["finance.view","finance.record_payment"]);if(!isUuid(id))return null;
  return withUser(ctx.userId,async(db)=>{
    const item=await one<UnmatchedRow&{order_status_at_receipt:string|null;resolution_note:string|null;resolved_at:Date|null;resolved_by_name:string|null;refund_reference:string|null;refunded_at:Date|null}>(db,`select u.id,u.order_id,u.invoice_id,coalesce(u.expected_amount,u.amount)::text expected_amount,coalesce(u.expected_currency,u.currency) expected_currency,u.provider_amount::text,u.provider_currency,u.evidence_status,
      u.gateway_transid,u.gateway_reference,u.reason,u.status,u.first_seen_at,u.last_seen_at,u.seen_count,u.order_status_at_receipt,u.resolution_note,u.resolved_at,u.refund_reference,u.refunded_at,
      p.full_name resolved_by_name,case when s.id is null then null else s.first_name||' '||s.last_name end student_name,s.admission_number
      from public.unmatched_payments u left join public.invoices i on i.school_id=u.school_id and i.id=u.invoice_id
      left join public.students s on s.school_id=i.school_id and s.id=i.student_id left join public.profiles p on p.id=u.resolved_by
      where u.id=$1 and u.school_id=$2 and u.domain='school_fee'`,[id,ctx.schoolId]);if(!item)return null;
    const observations=await rows<{provider_amount:string|null;provider_currency:string|null;gateway_transid:string|null;gateway_reference:string|null;evidence_status:string;observed_at:Date}>(db,
      `select provider_amount::text,provider_currency,gateway_transid,gateway_reference,evidence_status,observed_at from public.unmatched_payment_observations where unmatched_id=$1 order by observed_at desc limit 100`,[id]);
    const resolutions=await rows<{resolution:string;note:string;payment_id:string|null;actor_name:string;created_at:Date}>(db,
      `select r.resolution,r.note,r.payment_id,coalesce(p.full_name,'Unknown') actor_name,r.created_at from public.unmatched_payment_resolutions r left join public.profiles p on p.id=r.actor_id where r.unmatched_id=$1 order by r.created_at desc`,[id]);
    const payments=item.invoice_id?await rows<{id:string;receipt_number:string;amount:string;currency:string;received_on:string}>(db,`select p.id,r.receipt_number,p.amount::text,p.currency,p.received_on from public.payments p join public.payment_allocations a on a.school_id=p.school_id and a.payment_id=p.id join public.receipts r on r.school_id=p.school_id and r.payment_id=p.id where p.school_id=$1 and a.invoice_id=$2 and p.status='confirmed' order by p.created_at desc limit 50`,[ctx.schoolId,item.invoice_id]):[];
    return{item,observations,resolutions,payments};
  });
}
export async function resolveUnmatchedPayment(ctx:SchoolCtx,input:{id:string;resolution:"applied"|"refund_required"|"dismissed";note:string;paymentId?:string|null}){
  need(ctx,"finance.record_payment");if(!isUuid(input.id)||input.paymentId&&!isUuid(input.paymentId))throw new Error("Invalid resolution request");
  return withUser(ctx.userId,(db)=>one<{result:{status:string}}>(db,"select public.resolve_unmatched_payment($1,$2,$3,$4) as result",[input.id,input.resolution,input.note,input.paymentId??null]));
}

/** S2-063: a "refund required" decision is a request; completing it needs the provider
 *  reference, which is the only proof the money actually went back. */
export async function completeUnmatchedRefund(ctx:SchoolCtx,input:{id:string;providerReference:string;note?:string|null}){
  need(ctx,"finance.approve_refund");
  if(!isUuid(input.id))throw new Error("Invalid refund request");
  return withUser(ctx.userId,(db)=>one<{result:{refunded:boolean;provider_refund_reference:string}}>(db,
    "select public.complete_unmatched_refund($1,$2,$3) as result",
    [input.id,input.providerReference,input.note??null]));
}
