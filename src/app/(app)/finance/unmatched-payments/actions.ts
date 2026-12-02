"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done,failed,parseForm,safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { resolveUnmatchedPayment } from "@/dal/unmatched-payments";
import { uuid } from "@/lib/validation";
const schema=z.object({id:uuid,resolution:z.enum(["applied","refund_required","dismissed"]),note:z.string().trim().min(5).max(500),payment_id:uuid.optional().or(z.literal("").transform(()=>undefined))});
export async function resolveUnmatchedAction(_state:ActionState,form:FormData):Promise<ActionState>{return safe(async()=>{const ctx=await requireSchool("finance.record_payment");const parsed=parseForm(schema,form);if(!parsed.ok)return parsed.state;if(parsed.data.resolution==="applied"&&!parsed.data.payment_id)return failed("v.required");await resolveUnmatchedPayment(ctx,{id:parsed.data.id,resolution:parsed.data.resolution,note:parsed.data.note,paymentId:parsed.data.payment_id});revalidatePath("/finance/unmatched-payments");revalidatePath(`/finance/unmatched-payments/${parsed.data.id}`);return done("msg.saved");});}
