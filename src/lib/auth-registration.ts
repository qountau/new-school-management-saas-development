import {classifyAuthFailure,type AuthFailureCategory} from "./auth-errors";
export type RegistrationResult={status:"created";userId:string}|{status:"accepted_existing"}|{status:"delivery_failed"}|{status:"unavailable"};
type Dependencies={signUp:()=>Promise<string>;sendVerification:()=>Promise<void>;onFailure?:(stage:"signup"|"verification",category:AuthFailureCategory)=>void};

/** Testable registration orchestration. Duplicate and successful requests share delivery behavior. */
export async function executeRegistration(deps:Dependencies):Promise<RegistrationResult>{let outcome:RegistrationResult;
 try{outcome={status:"created",userId:await deps.signUp()};}
 catch(error){const category=classifyAuthFailure(error);deps.onFailure?.("signup",category);if(category!=="duplicate")return{status:"unavailable"};outcome={status:"accepted_existing"};}
 try{await deps.sendVerification();return outcome;}
 catch(error){const category=classifyAuthFailure(error);deps.onFailure?.("verification",category);return category==="mail_configuration"||category==="mail_transport"?{status:"delivery_failed"}:{status:"unavailable"};}
}

export async function executeOwnerActivationDelivery(deliver:()=>Promise<{delivery:"sent"|"failed"}>){try{const result=await deliver();return result.delivery;}catch{return"failed" as const;}}
