// Server-only helpers for the online-payments module: gateway configuration
// and URL building. The AzamPay client lives in ./azampay/.

import "server-only";
import { headers } from "next/headers";
import { one, withUser } from "@/lib/db";
import { decryptSecret } from "./secret-box";
import { type AzamPayConfig } from "./azampay/config";
import {schoolAzamPayEnvironment} from "./azampay/environment";

export type GatewayRow = {
  school_id: string;
  provider: string;
  base_url: string;
  vendor_id: string;
  api_key: string;
  api_secret: string;
  webhook_secret: string | null;
  is_active: boolean;
};

/**
 * Turn a stored gateway row into the config the AzamPay client expects.
 *
 * DB column mapping (these columns were reused across successive providers):
 *   vendor_id  → AzamPay clientId
 *   api_key    → AzamPay apiKey
 *   api_secret → AzamPay clientSecret
 *   base_url   → informational only (AzamPay client uses environment-based hosts)
 */
export function toAzamPayConfig(row: {
  base_url: string | null;
  vendor_id: string | null;
  api_key: string | null;
  api_secret: string | null;
}): AzamPayConfig {
  const environment=schoolAzamPayEnvironment();
  if(!environment.ok)throw new Error("AZAMPAY_ENVIRONMENT must be explicitly set to sandbox or production");

  return {
    environment: environment.environment,
    appName: process.env.AZAMPAY_APP_NAME?.trim() ?? "shule-desk",
    clientId: row.vendor_id?.trim() ?? "",
    clientSecret: row.api_secret?.trim() ?? "",
    apiKey: row.api_key?.trim() ?? "",
  };
}

/**
 * Public origin of this deployment, used for the buyer's redirect URL.
 * Set APP_URL in the environment when the app runs behind a proxy.
 */
export async function appOrigin(): Promise<string> {
  const envUrl = process.env.APP_URL?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, "");
  const h = await headers();
  const host = h.get("x-forwarded-host")?.split(",")[0]?.trim() ?? h.get("host");
  if (!host) return "";
  const isLocal = host.startsWith("localhost") || host.startsWith("127.") || /^\d+\.\d+\.\d+\.\d+(:|$)/.test(host);
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

// ---------------------------------------------------------------------------
// Tenant-scoped access to gateway secrets.
// ---------------------------------------------------------------------------

export type GatewaySecrets = {
  school_id: string;
  provider: string;
  base_url: string;
  vendor_id: string;
  api_key: string;
  api_secret: string;
  webhook_secret: string | null;
  is_active: boolean;
};

/**
 * Tenant-scoped read of a school's gateway credentials.
 *
 * Section 3 F1: this used to run on the raw pool ("owner-connection read"), which
 * meant the runtime login had to hold a direct SELECT on payment_gateways - a
 * second read it should never have had. It now runs under withUser(), so the
 * caller must be a signed-in session and the RLS policy on payment_gateways
 * (`has_permission(school_id, 'settings.manage')`) decides which school's row is
 * visible. There is no path where a caller supplies both the school and the
 * connection.
 *
 * Callers must already have established school authority (requireSchool) - the
 * action that uses this one requires finance.record_payment and is school-bound.
 */
export async function getGatewaySecrets(userId: string, schoolId: string): Promise<GatewaySecrets | null> {
  const row = await withUser(userId, (db) =>
    one<Record<string, string | boolean | null>>(
      db,
      "select school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active from public.payment_gateways where school_id = $1",
      [schoolId],
    ),
  );
  if (!row) return null;
  return {
    school_id: String(row.school_id),
    provider: String(row.provider),
    base_url: String(row.base_url ?? ""),
    vendor_id: String(row.vendor_id),
    api_key: decryptSecret(row.api_key as string) ?? "",
    api_secret: decryptSecret(row.api_secret as string) ?? "",
    webhook_secret: decryptSecret(row.webhook_secret as string | null),
    is_active: Boolean(row.is_active),
  };
}
