import type {AzamPayEnvironment} from "./config";
export type SchoolAzamPayEnvironmentResult={ok:true;environment:AzamPayEnvironment}|{ok:false;code:"environment_not_configured"|"invalid_environment"};

/** School-gateway mode is explicit: a missing/misspelled key must never silently select a provider environment. */
export function schoolAzamPayEnvironment(env:{AZAMPAY_ENVIRONMENT?:string}=process.env as {AZAMPAY_ENVIRONMENT?:string}):SchoolAzamPayEnvironmentResult{
  const value=env.AZAMPAY_ENVIRONMENT?.trim().toLowerCase();
  if(!value)return{ok:false,code:"environment_not_configured"};
  if(value!=="sandbox"&&value!=="production")return{ok:false,code:"invalid_environment"};
  return{ok:true,environment:value};
}
