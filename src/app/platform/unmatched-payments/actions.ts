"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { requirePlatformAdmin } from "@/lib/context";
import { resolvePlatformUnmatched } from "@/dal/platform-unmatched";
export async function resolvePlatformUnmatchedAction(_prev:ActionState,form:FormData):Promise<ActionState>{const parsed=z.object({id:z.string().uuid(),resolution:z.enum(["applied","refund_required","dismissed"]),note:z.string().trim().min(5).max(500)}).safeParse(Object.fromEntries(form));if(!parsed.success)return{ok:false,message:"Enter a valid decision and explanation.",ts:Date.now()};try{const ctx=await requirePlatformAdmin();await resolvePlatformUnmatched(ctx,parsed.data);revalidatePath("/platform/unmatched-payments");return{ok:true,message:"Decision recorded.",ts:Date.now()};}catch{return{ok:false,message:"The decision was refused. Confirm provider evidence and current status.",ts:Date.now()};}}
