import "server-only";
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { auth } from "@/lib/better-auth";
import { authPool } from "@/db/auth";
import { classifyAuthFailure } from "@/lib/auth-errors";

export type DeliveryResult={accepted:boolean;delivery:"sent"|"failed";detail?:"configuration"|"transport"|"database"};
export type OwnerActivationResult={userId:string;account:"created"|"legacy"|"existing";credential:"active"|"activation_pending";delivery:"not_needed"|"sent"|"failed"};
export type RegistrationResult={status:"created";userId:string}|{status:"accepted_existing"}|{status:"delivery_failed"}|{status:"unavailable"};
const normalized=(email:string)=>email.trim().toLowerCase();
const errorKind=(error:unknown):DeliveryResult["detail"]=>{
  const category=classifyAuthFailure(error);return category==="mail_configuration"||category==="configuration"?"configuration":category==="database_schema"?"database":"transport";
};

/** Better Auth is the only production authentication protocol. Duplicate outcomes remain non-enumerating. */
export async function registerUser(input:{email:string;password:string;fullName:string}):Promise<RegistrationResult>{
  const email=normalized(input.email);const requestHeaders=await headers();let outcome:RegistrationResult;
  try{
    const result=await auth.api.signUpEmail({body:{email,password:input.password,name:input.fullName.trim(),callbackURL:"/login?verified=1"},headers:requestHeaders});
    outcome={status:"created",userId:result.user.id};
  }catch(error){
    const category=classifyAuthFailure(error);console.error("[auth] registration failed",{category});
    if(category!=="duplicate")return{status:"unavailable"};
    outcome={status:"accepted_existing"};
  }
  try{
    // Better Auth keeps unknown/already-verified addresses non-enumerating and applies a timing floor.
    await auth.api.sendVerificationEmail({body:{email,callbackURL:"/login?verified=1"},headers:requestHeaders});return outcome;
  }catch(error){
    const category=classifyAuthFailure(error);console.error("[auth] registration verification delivery failed",{category});
    return category==="mail_configuration"||category==="mail_transport"?{status:"delivery_failed"}:{status:"unavailable"};
  }
}
export async function verifyLogin(email:string,password:string):Promise<string|null>{
  try{
    const result=await auth.api.signInEmail({body:{email:normalized(email),password,callbackURL:"/dashboard",rememberMe:true},headers:await headers()});
    if("twoFactorRedirect" in result&&result.twoFactorRedirect)return "mfa-required";
    return result.user.id;
  }catch{return null;}
}
/** Session cookies are issued atomically by Better Auth's Next.js integration. */
export async function startSession(_userId:string):Promise<void>{}
export async function endSession():Promise<void>{await auth.api.signOut({headers:await headers()});}
export async function getSessionUserId():Promise<string|null>{return (await auth.api.getSession({headers:await headers()}))?.user.id??null;}
export async function getUserEmail(userId:string):Promise<string|null>{const s=await auth.api.getSession({headers:await headers()});return s?.user.id===userId?s.user.email:null;}
export async function getAuthAssurance(userId:string):Promise<{twoFactorEnabled:boolean;fresh:boolean}|null>{
  const s=await auth.api.getSession({headers:await headers()});if(!s||s.user.id!==userId)return null;
  const user=s.user as typeof s.user&{twoFactorEnabled?:boolean};
  return{twoFactorEnabled:user.twoFactorEnabled===true,fresh:Date.now()-new Date(s.session.createdAt).getTime()<=10*60*1000};
}

export async function requestPasswordReset(email:string):Promise<DeliveryResult>{
  try{
    await auth.api.requestPasswordReset({body:{email:normalized(email),redirectTo:"/reset"},headers:await headers()});
    return{accepted:true,delivery:"sent"};
  }catch(error){const detail=errorKind(error);console.error("[auth] password-reset delivery failed",{category:detail});return{accepted:false,delivery:"failed",detail};}
}
export async function resetPassword(token:string,newPassword:string):Promise<boolean>{
  try{await auth.api.resetPassword({body:{token:token.trim(),newPassword}});return true;}catch{return false;}
}

/** Create or inspect an owner identity, then send one non-sensitive activation email when needed. */
export async function provisionOwnerAccount(input:{email:string;fullName:string}):Promise<OwnerActivationResult>{
  const email=normalized(input.email);
  const existing=(await authPool.query<{id:string;verified:boolean;provenance:string|null}>(
    `select id,"emailVerified" as verified,"verificationProvenance" as provenance from better_auth."user" where email=$1`,[email])).rows[0];
  let userId=existing?.id; let account:OwnerActivationResult["account"]="existing";
  if(!userId){
    const legacy=(await authPool.query<{id:string}>("select id::text from auth.users where lower(email)=$1",[email])).rows[0];
    userId=legacy?.id??randomUUID(); account=legacy?"legacy":"created";
    const client=await authPool.connect();
    try{
      await client.query("begin");
      await client.query(`insert into better_auth."user"(id,name,email,"emailVerified","verificationProvenance") values($1,$2,$3,false,'owner_activation_pending')`,[userId,input.fullName.trim(),email]);
      await client.query("select public.sync_better_auth_identity($1::uuid,$2,$3)",[userId,email,input.fullName.trim()]);
      await client.query("commit");
    }catch(error){await client.query("rollback").catch(()=>undefined);throw error;}finally{client.release();}
  }
  const credential=(await authPool.query<{ok:boolean}>(`select exists(select 1 from better_auth.account where "userId"=$1 and "providerId"='credential' and password is not null) as ok`,[userId])).rows[0]?.ok??false;
  if(credential&&existing?.verified)return{userId,account,credential:"active",delivery:"not_needed"};
  await authPool.query(`update better_auth."user" set "verificationProvenance"='owner_activation_pending' where id=$1 and not "emailVerified"`,[userId]);
  const sent=await requestPasswordReset(email);
  return{userId,account,credential:"activation_pending",delivery:sent.delivery};
}
export async function requestOwnerActivation(email:string):Promise<DeliveryResult>{
  const exists=(await authPool.query<{ok:boolean}>(`select exists(select 1 from better_auth."user" where email=$1) as ok`,[normalized(email)])).rows[0]?.ok;
  if(!exists)return{accepted:true,delivery:"sent"}; // non-enumerating result
  return requestPasswordReset(email);
}
