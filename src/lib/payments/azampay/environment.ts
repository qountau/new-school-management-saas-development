import type {AzamPayEnvironment} from "./config";
export type SchoolAzamPayEnvironmentResult={ok:true;environment:AzamPayEnvironment}|{ok:false;code:"environment_not_configured"|"invalid_environment"};

/** School-gateway mode is explicit: a missing/misspelled key must never silently select a provider environment. */
export function schoolAzamPayEnvironment(env:{AZAMPAY_ENVIRONMENT?:string}=process.env as {AZAMPAY_ENVIRONMENT?:string}):SchoolAzamPayEnvironmentResult{
  const value=env.AZAMPAY_ENVIRONMENT?.trim().toLowerCase();
  if(!value)return{ok:false,code:"environment_not_configured"};
  if(value!=="sandbox"&&value!=="production")return{ok:false,code:"invalid_environment"};
  return{ok:true,environment:value};
}

/**
 * Platform-console gateway mode. Same rule as the school gateway, and the same
 * rule `platformProviderConfig()` already enforces in platform-settlement.ts:
 * the setting is explicit, and an absent or misspelled value yields no
 * environment at all.
 *
 * This exists so the platform CHECKOUT route stops resolving its own config. It
 * previously did `PLATFORM_AZAMPAY_ENVIRONMENT ?? "sandbox"`, which is the exact
 * defect PAY-003 fixed in the settlement module -- "sandbox" and "production"
 * are different hosts, so a deployment that forgot the variable would quietly
 * initiate real checkouts against the sandbox host, collect nothing, and leave
 * the subscription invoice unpaid while telling the school a payment had begun.
 */
export function platformAzamPayEnvironment(env:{PLATFORM_AZAMPAY_ENVIRONMENT?:string}=process.env as {PLATFORM_AZAMPAY_ENVIRONMENT?:string}):SchoolAzamPayEnvironmentResult{
  const value=env.PLATFORM_AZAMPAY_ENVIRONMENT?.trim().toLowerCase();
  if(!value)return{ok:false,code:"environment_not_configured"};
  if(value!=="sandbox"&&value!=="production")return{ok:false,code:"invalid_environment"};
  return{ok:true,environment:value};
}
