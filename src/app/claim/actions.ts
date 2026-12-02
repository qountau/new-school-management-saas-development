"use server";

import {revalidatePath} from "next/cache";
import {redirect} from "next/navigation";
import type {ActionState} from "@/lib/action-types";
import {withUser} from "@/lib/db";
import {requireUser} from "@/lib/context";
import {guardianClaimErrorMessage,hashGuardianInvitationToken} from "@/lib/guardian-invitations";

export async function claimInvitationAction(_previous:ActionState,formData:FormData):Promise<ActionState>{
 const ctx=await requireUser();
 const token=String(formData.get("token")??"").trim();
 if(!/^gi_[a-f0-9]{48}$/i.test(token))return{ok:false,message:"This invitation code is invalid.",ts:Date.now()};

 try{
  await withUser(ctx.userId,db=>db.query("select public.claim_guardian_invitation($1)",[hashGuardianInvitationToken(token)]));
 }catch(error:unknown){
  return{ok:false,message:guardianClaimErrorMessage(error),ts:Date.now()};
 }

 revalidatePath("/dashboard");
 redirect("/dashboard");
}
