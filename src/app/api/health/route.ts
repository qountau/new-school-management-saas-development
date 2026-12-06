import { NextResponse } from "next/server";
import { pool } from "@/db";
import { authPool } from "@/db/auth";
import { checkAuthDatabaseReadiness,publicReadiness } from "@/lib/auth-db-readiness";
import {checkDatabaseTargets} from "@/lib/database-target";
import {mailConfigurationReadiness} from "@/lib/mail-config";
import {schoolAzamPayEnvironment} from "@/lib/payments/azampay/environment";
import {storageConfigurationReadiness} from "@/lib/storage/config";
import {smsConfigurationReadiness,smsDispatchEnabled} from "@/lib/sms/config";

export const dynamic="force-dynamic";
type Check={status:"ok"|"error"|"warning";code?:string};
const configured=(names:string[])=>names.every((name)=>Boolean(process.env[name]?.trim()));

/** Read-only, sanitized readiness check. It never runs migrations or returns provider errors. */
export async function GET(){
  const checks:Record<string,Check>={};
  try{await pool.query("select 1");checks.application_database={status:"ok"};}
  catch{checks.application_database={status:"error",code:"connection_failed"};}

  const target=checkDatabaseTargets(process.env.DATABASE_URL??"",process.env.AUTH_DATABASE_URL??"",process.env.DATABASE_TARGET_FINGERPRINT?.trim());
  checks.database_target=target.ok?(target.code==="verified"?{status:"ok"}:{status:"warning",code:"provider_identity_unverified"}):{status:"error",code:target.code};
  const auth=await checkAuthDatabaseReadiness(pool,authPool,process.env.AUTH_DB_ROLE?.trim()||"better_auth_runtime");
  checks.authentication_database=publicReadiness(auth);
  if(!auth.ok)console.error("[health] auth database readiness failed",{category:auth.code,missing_table_count:auth.missingTables?.length??0,missing_column_count:auth.missingColumns?.length??0,missing_index_count:auth.missingIndexes?.length??0});

  // UPLOAD_INTENT_SECRET is part of the runtime contract: without it no document can
  // be filed at all (Section 3 hardening removed the BETTER_AUTH_SECRET fallback).
  const runtime= configured(["DATABASE_URL","AUTH_DATABASE_URL","BETTER_AUTH_SECRET","UPLOAD_INTENT_SECRET","APP_URL"]);
  checks.runtime_configuration=runtime?{status:"ok"}:{status:"error",code:"required_configuration_missing"};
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
  return NextResponse.json({status,checks,timestamp:new Date().toISOString()},{status:requiredFailed?503:200,headers:{"Cache-Control":"no-store","X-Health-Status":status}});
}
