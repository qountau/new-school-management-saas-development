import { NextResponse } from "next/server";
import { Pool } from "pg";
import { checkAuthDatabaseReadiness,publicReadiness } from "@/lib/auth-db-readiness";
import { REQUIRED_RUNTIME_VARIABLES } from "@/lib/config/issues";
import { checkDatabaseTargets } from "@/lib/database-target";
import { mailConfigurationReadiness } from "@/lib/mail-config";
import { schoolAzamPayEnvironment } from "@/lib/payments/azampay/environment";
import { storageConfigurationReadiness } from "@/lib/storage/config";
import { smsConfigurationReadiness,smsDispatchEnabled } from "@/lib/sms/config";

/**
 * Readiness endpoint.
 *
 * It deliberately does NOT import `@/db` or `@/db/auth`. Both throw while their module is
 * evaluated when their connection string is absent, and those are precisely the failures this
 * endpoint exists to report: importing them made `/api/health` return the same opaque 500 as every
 * other route, so the one page an operator opens to find out what is broken was broken too. The
 * pools are created here instead, from the same environment, and only when there is a URL to give
 * them. The import-time checks in `src/db/*` continue to guard the application itself.
 */

export const dynamic="force-dynamic";
type Check={status:"ok"|"error"|"warning";code?:string;missing?:string[];blank?:string[];expected_role?:string};
/** Drops undefined fields so the JSON shape of an unaffected check cannot change. */
const check=(value:Check):Check=>Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined)) as Check;
/** Names only. A value must never reach this response, which is unauthenticated. */
const missingOf=(names:readonly string[])=>names.filter((name)=>!process.env[name]?.trim());
const configured=(names:string[])=>names.every((name)=>Boolean(process.env[name]?.trim()));

/** A pool that answers `select 1` or throws, created per invocation and closed again. */
async function probe(connectionString:string|undefined,applicationName:string):Promise<boolean>{
  if(!connectionString?.trim())return false;
  const pool=new Pool({connectionString,application_name:applicationName,max:1,connectionTimeoutMillis:5_000,statement_timeout:5_000});
  try{await pool.query("select 1");return true;}
  catch{return false;}
  finally{await pool.end().catch(()=>{});}
}

/** Read-only, sanitized readiness check. It never runs migrations or returns provider errors. */
export async function GET(){
  const checks:Record<string,Check>={};
  const databaseUrl=process.env.DATABASE_URL?.trim();
  const authUrl=process.env.AUTH_DATABASE_URL?.trim();

  const appReady=await probe(databaseUrl,"shuledesk-health");
  checks.application_database=check(appReady?{status:"ok"}:{status:"error",code:databaseUrl?"connection_failed":"missing",missing:databaseUrl?undefined:["DATABASE_URL"]});

  // An absent URL is "missing", not "invalid_configuration": the distinction is what tells an
  // operator whether to set a variable or to correct one they already set.
  const target=databaseUrl&&authUrl
    ? checkDatabaseTargets(databaseUrl,authUrl,process.env.DATABASE_TARGET_FINGERPRINT?.trim())
    : null;
  // `provider_identity_unverified` used to cover two different situations — no fingerprint
  // configured at all, and a fingerprint that cannot be checked because a URL will not parse —
  // and a variable cannot be added to fix the second. Name the variable instead: an operator who
  // sets a fingerprint that is already set learns nothing and loses a deploy cycle.
  // `missing` is only ever used for a variable that is genuinely absent; a malformed URL is
  // `invalid_configuration`, and saying it is "missing" would send someone to create a variable
  // they already have.
  const configuredFingerprint=process.env.DATABASE_TARGET_FINGERPRINT?.trim();
  checks.database_target=check(!target?{status:"error",code:"missing",missing:["DATABASE_URL","AUTH_DATABASE_URL"].filter((name)=>!process.env[name]?.trim())}
    :!target.ok?{status:"error",code:target.code}
    :target.code==="verified"?{status:"ok"}
    :{status:"warning",code:"provider_identity_unverified",missing:configuredFingerprint?["DATABASE_URL","AUTH_DATABASE_URL"]:["DATABASE_TARGET_FINGERPRINT"]});

  // Readiness is only meaningful against a reachable pair of connections. A missing URL is
  // reported as such rather than as a table/schema problem, which would send an operator looking
  // in the wrong place.
  if(!appReady||!authUrl){
    checks.authentication_database={status:"error",code:!authUrl?"missing":"connection_failed"};
    console.error("[health] auth database readiness skipped",{code:checks.authentication_database.code});
  }else{
    const appPool=new Pool({connectionString:databaseUrl,application_name:"shuledesk-health",max:1,connectionTimeoutMillis:5_000,statement_timeout:5_000});
    const authPool=new Pool({connectionString:authUrl,application_name:"shuledesk-health-auth",max:1,connectionTimeoutMillis:5_000,statement_timeout:5_000});
    try{
      const expectedAuthRole=process.env.AUTH_DB_ROLE?.trim()||"better_auth_runtime";
      const auth=await checkAuthDatabaseReadiness(appPool,authPool,expectedAuthRole);
      checks.authentication_database=publicReadiness(auth);
      // For `role_membership`, say which role AUTH_DB_ROLE expects, because that failure is
      // otherwise ambiguous: the login may be exactly the right role and still be a member of one
      // it should not be, so "role_membership" alone sends an operator to re-check a username that
      // is already correct.
      // Not added elsewhere: `wrong_login` already names the problem, and several codes return
      // before the probe has verified the login is a safe, non-privileged role at all. The shape of
      // each code is pinned by tests/auth/health-route.test.mjs, which is an audit contract.
      if(auth.code==="role_membership")checks.authentication_database.expected_role=expectedAuthRole;
      if(!auth.ok)console.error("[health] auth database readiness failed",{category:auth.code,missing_table_count:auth.missingTables?.length??0,missing_column_count:auth.missingColumns?.length??0,missing_index_count:auth.missingIndexes?.length??0});
    }catch{
      checks.authentication_database={status:"error",code:"readiness_probe_failed"};
    }finally{
      await Promise.all([appPool.end().catch(()=>{}),authPool.end().catch(()=>{})]);
    }
  }

  // UPLOAD_INTENT_SECRET is part of the runtime contract: without it no document can
  // be filed at all (Section 3 hardening removed the BETTER_AUTH_SECRET fallback).
  // DB_APP_ROLE belongs here: src/lib/db.ts refuses to start in production without it, so a
  // deployment missing it cannot serve a single page. The list is shared with the configuration
  // gate (src/lib/config/issues.ts) so the two cannot drift, and the response NAMES what is
  // missing: "required_configuration_missing" alone sent an operator comparing two lists by eye.
  const blankRuntime=REQUIRED_RUNTIME_VARIABLES.filter((name)=>process.env[name]!==undefined&&!process.env[name]?.trim());
  // Absent and blank are disjoint: a value that exists and is empty is "blank", never "missing".
  const missingRuntime=REQUIRED_RUNTIME_VARIABLES.filter((name)=>process.env[name]===undefined);
  // A required variable that is SET but blank is a different fault from one that is absent, and
  // only the second is fixed by adding a variable. Reporting both as "missing" is how an operator
  // spends a deploy cycle adding something they already have. VARCHAR is an eslint-proof nod to
  // the Vercel dashboard, where a value can look present and be an empty string.
  checks.runtime_configuration=missingRuntime.length||blankRuntime.length
    ? {status:"error",code:"required_configuration_missing",missing:missingRuntime,
       ...(blankRuntime.length?{blank:blankRuntime}:{})}
    : {status:"ok"};
  // C15-05: every /api/cron/* route answers 503 without CRON_SECRET, and `dispatch` needs it to
  // reach the two destructive jobs. A deployment missing it looks perfectly healthy from the
  // outside while running no scheduled work at all. Reported as a warning, not an outage: a
  // preview or a local build schedules nothing and is not unhealthy.
  checks.cron_configuration = process.env.CRON_SECRET?.trim()
    ? { status: "ok" }
    : { status: "warning", code: "cron_secret_missing" };

  const mail=mailConfigurationReadiness();
  checks.mail=mail.ok?{status:"ok"}:{status:"error",code:mail.code};
  const schoolPaymentsEnabled=process.env.ONLINE_PAYMENTS_ENABLED?.trim()==="on";
  const schoolPaymentEnvironment=schoolAzamPayEnvironment();
  checks.payment_provider=!schoolPaymentsEnabled?{status:"warning",code:"disabled"}:!schoolPaymentEnvironment.ok?{status:"error",code:schoolPaymentEnvironment.code}:{status:"warning",code:"school_credentials_unverified"};
  checks.platform_payment_provider=configured(["PLATFORM_AZAMPAY_APP_NAME","PLATFORM_AZAMPAY_CLIENT_ID","PLATFORM_AZAMPAY_CLIENT_SECRET","PLATFORM_AZAMPAY_API_KEY","PLATFORM_AZAMPAY_ENVIRONMENT"])?{status:"warning",code:"configured_unverified"}:{status:"warning",code:"not_configured"};
  const storage=storageConfigurationReadiness();
  checks.storage=storage.ok?{status:"warning",code:"configured_unverified"}:storage.code==="not_configured"?{status:"warning",code:storage.code}:{status:"error",code:storage.code};
  const sms=smsConfigurationReadiness();
  checks.sms_provider=!sms.ok?{status:"warning",code:sms.code}:!smsDispatchEnabled()?{status:"warning",code:"dispatch_disabled"}:{status:"warning",code:"configured_unverified"};

  const requiredFailed=[checks.application_database,checks.authentication_database,checks.database_target,checks.runtime_configuration,checks.mail,checks.payment_provider,checks.storage].some((c)=>c.status==="error");
  const warning=Object.values(checks).some((c)=>c.status==="warning");
  const status=requiredFailed?"unhealthy":warning?"degraded":"healthy";
  // The runtime-configuration detail has always lived at checks.runtime_configuration, and an
  // operator reading `response.missing` therefore always saw `undefined` — which reads exactly
  // like "the field is not deployed" and sent a real investigation after a missing deployment
  // that was never missing. Keep the nested shape (it is the contract the other checks use) and
  // mirror ONLY the two name-lists to the top level so the field is discoverable where it is
  // looked for. Names only: no value of any variable may reach this unauthenticated response.
  const runtime=checks.runtime_configuration;
  const absent=runtime.missing??[];
  const blank=runtime.blank??[];
  return NextResponse.json({
    status,
    ...(absent.length||blank.length?{missing:absent,...(blank.length?{blank}: {})}:{}),
    checks,
    timestamp:new Date().toISOString()
  },{status:requiredFailed?503:200,headers:{"Cache-Control":"no-store","X-Health-Status":status}});
}