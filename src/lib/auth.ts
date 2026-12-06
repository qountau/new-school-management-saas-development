import "server-only";
import { headers } from "next/headers";
import { auth } from "@/lib/better-auth";
import { authPool } from "@/db/auth";
import { classifyAuthFailure } from "@/lib/auth-errors";
import {executeRegistration,type RegistrationResult} from "@/lib/auth-registration";
import {clearFailedSignIns,isAccountLocked,recordFailedSignIn} from "@/lib/login-throttle";

export type DeliveryResult={accepted:boolean;delivery:"sent"|"failed";detail?:"configuration"|"transport"|"database"};
const normalized=(email:string)=>email.trim().toLowerCase();
const errorKind=(error:unknown):DeliveryResult["detail"]=>{
  const category=classifyAuthFailure(error);return category==="mail_configuration"||category==="configuration"?"configuration":category==="database_schema"?"database":"transport";
};

/** Better Auth is the only production authentication protocol. Duplicate outcomes remain non-enumerating. */
export async function registerUser(input:{email:string;password:string;fullName:string}):Promise<RegistrationResult>{
  const email=normalized(input.email);const requestHeaders=await headers();
  return executeRegistration({
    signUp:async()=>{const result=await auth.api.signUpEmail({body:{email,password:input.password,name:input.fullName.trim(),callbackURL:"/login?verified=1"},headers:requestHeaders});return result.user.id;},
    // Better Auth keeps unknown/already-verified addresses non-enumerating and applies a timing floor.
    sendVerification:async()=>{await auth.api.sendVerificationEmail({body:{email,callbackURL:"/login?verified=1"},headers:requestHeaders});},
    onFailure:(stage,category)=>console.error("[auth] registration operation failed",{stage,category}),
  });
}
/**
 * Credential check with the per-account throttle in front of it.
 *
 * The IP-only limiter inside Better Auth is not a control against a determined
 * attacker (S3-05): rotating x-forwarded-for gives a fresh bucket each time.
 * This counter is keyed by the account, so rotating addresses does not help.
 *
 * A locked account gets the same answer as a wrong password — the caller must not
 * learn whether the address exists or is locked.
 */
export async function verifyLogin(email:string,password:string):Promise<string|null>{
  const address=normalized(email);
  if(await isAccountLocked(address)){console.warn("[auth] sign-in refused: account throttle",{reason:"locked"});return null;}
  try{
    const result=await auth.api.signInEmail({body:{email:address,password,callbackURL:"/dashboard",rememberMe:true},headers:await headers()});
    if("twoFactorRedirect" in result&&result.twoFactorRedirect){
      // The password was correct, so the failure counter must not keep a legitimate
      // user out of their own second factor.
      await clearFailedSignIns(address);
      return "mfa-required";
    }
    await clearFailedSignIns(address);
    return result.user.id;
  }catch{await recordFailedSignIn(address);return null;}
}
/** Session cookies are issued atomically by Better Auth's Next.js integration. */
export async function startSession(_userId:string):Promise<void>{}
export async function endSession():Promise<void>{await auth.api.signOut({headers:await headers()});}
export async function getSessionUserId():Promise<string|null>{return (await auth.api.getSession({headers:await headers()}))?.user.id??null;}
export async function getUserEmail(userId:string):Promise<string|null>{const s=await auth.api.getSession({headers:await headers()});return s?.user.id===userId?s.user.email:null;}
export async function getAuthAssurance(userId:string):Promise<{twoFactorEnabled:boolean;fresh:boolean}|null>{
  const s=await auth.api.getSession({headers:await headers()});if(!s||s.user.id!==userId)return null;
  const user=s.user as typeof s.user&{twoFactorEnabled?:boolean};
  const assurance=(await authPool.query<{mfa_verified_at:Date}>(`select mfa_verified_at from better_auth.session_assurance where session_id=$1 and user_id=$2 and mfa_verified_at>now()-interval '10 minutes'`,[s.session.id,userId])).rows[0];
  return{twoFactorEnabled:user.twoFactorEnabled===true,fresh:Boolean(assurance)};
}

export type PasswordChangeResult="changed"|"wrong-current-password"|"unauthenticated"|"failed";

/**
 * Change the signed-in user's own password.
 *
 * `revokeOtherSessions` is passed explicitly: Better Auth defaults it to false, which
 * would leave an attacker's already-established session alive after the victim
 * changes their password. The current session survives, which is what a user expects.
 * The current password is re-checked by Better Auth, so this cannot be driven by a
 * stolen session cookie alone.
 */
export async function changeOwnPassword(currentPassword:string,newPassword:string,requestHeaders?:Headers):Promise<PasswordChangeResult>{
  try{
    await auth.api.changePassword({
      body:{currentPassword,newPassword,revokeOtherSessions:true},
      headers:requestHeaders??await headers(),
    });
    return "changed";
  }catch(error){
    const status=(error as {status?:unknown;statusCode?:unknown;body?:{code?:string}});
    const code=typeof status.body?.code==="string"?status.body.code:"";
    if(code==="INVALID_PASSWORD"||/invalid password/i.test(String((error as Error)?.message))){
      return "wrong-current-password";
    }
    if(/unauthorized|session/i.test(code)||status.status===401||status.statusCode===401){
      return "unauthenticated";
    }
    console.error("[auth] password change failed",{category:classifyAuthFailure(error)});
    return "failed";
  }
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

export async function requestOwnerActivation(email:string):Promise<DeliveryResult>{
  const exists=(await authPool.query<{ok:boolean}>(`select exists(select 1 from better_auth."user" where email=$1) as ok`,[normalized(email)])).rows[0]?.ok;
  if(!exists)return{accepted:true,delivery:"sent"}; // non-enumerating result
  return requestPasswordReset(email);
}
