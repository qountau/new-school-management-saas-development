import {createHash} from "node:crypto";

export function hashGuardianInvitationToken(token:string):string{
 return createHash("sha256").update(token,"utf8").digest("hex");
}

type DatabaseError={code?:unknown};
export function guardianClaimErrorMessage(error:unknown):string{
 const code=typeof error==="object"&&error!==null?String((error as DatabaseError).code??""):"";
 if(code==="54000")return"This guardian record is already linked to another account.";
 if(code==="P0002"||code==="23514"||code==="22023")return"This invitation is invalid, expired, revoked, or already used.";
 return"The invitation could not be claimed. Please try again later.";
}
