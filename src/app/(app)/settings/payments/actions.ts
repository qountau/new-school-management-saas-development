"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { makePaymentsT } from "@/lib/i18n/payments";
import { testConnectivity, AzamPayError } from "@/lib/payments/azampay/client";
import { toAzamPayConfig, type GatewayRow } from "@/lib/payments/gateway";
import { decryptSecret, encryptSecret } from "@/lib/payments/secret-box";
import { bool, text } from "@/lib/validation";

const refresh = () => { revalidatePath("/settings", "layout"); revalidatePath("/finance", "layout"); };

const saveSchema = z.object({
  base_url: z.string({ message: "v.required" }).url({ message: "v.invalid" }).max(200, { message: "v.tooLong" }),
  vendor_id: text(2, 60),
  api_key: z.string().max(200, { message: "v.tooLong" }).optional(),
  api_secret: z.string().max(200, { message: "v.tooLong" }).optional(),
  webhook_secret: z.string().max(200, { message: "v.tooLong" }).optional(),
  is_active: bool,
});

/** Save or replace the school's AzamPay gateway credentials. Empty key/secret
 *  fields keep the stored values, so settings can be adjusted without re-entering
 *  credentials from the AzamPay onboarding letter. */
export async function saveGatewayAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    const tp = makePaymentsT(ctx.lang);
    const p = parseForm(saveSchema, fd);
    if (!p.ok) return p.state;
    const d = p.data;

    const existing = await withUser(ctx.userId, (db) => one<Pick<GatewayRow, "api_key" | "api_secret"> & { webhook_secret: string | null }>(
      db, "select api_key, api_secret, webhook_secret from public.payment_gateways where school_id = $1", [ctx.schoolId]));
    // Encrypt before storage. Empty fields keep the previously stored (already
    // encrypted or legacy plaintext) values — encryptSecret passes enc:v1: values through.
    const apiKey = (d.api_key && d.api_key.trim()) ? encryptSecret(d.api_key.trim()) : existing?.api_key;
    const secret = (d.api_secret && d.api_secret.trim()) ? encryptSecret(d.api_secret.trim()) : existing?.api_secret;
    const webhookSecret = d.webhook_secret?.trim() ? encryptSecret(d.webhook_secret.trim()) : existing?.webhook_secret ?? null;
    if (!apiKey || !secret) {
      return { ok: false, errors: { api_key: "v.required" }, messageKey: "err.fixFields", ts: Date.now() };
    }

    await withUser(ctx.userId, (db) => db.query(
      `insert into public.payment_gateways (school_id, provider, base_url, vendor_id, api_key, api_secret, webhook_secret, is_active, updated_by)
       values ($1, 'azampay', $2, $3, $4, $5, $6, $7, auth.uid())
       on conflict (school_id) do update set
         provider = 'azampay', base_url = excluded.base_url, vendor_id = excluded.vendor_id,
         api_key = excluded.api_key, api_secret = excluded.api_secret,
         webhook_secret = excluded.webhook_secret, is_active = excluded.is_active,
         updated_by = auth.uid(), updated_at = now()`,
      [ctx.schoolId, d.base_url.trim(), d.vendor_id, apiKey, secret, webhookSecret, d.is_active]));
    refresh();
    return { ok: true, message: tp("pset.saved"), ts: Date.now() };
  });
}

/**
 * Connectivity test on the SAVED credentials: attempts a token fetch + status
 * query for a probe reference. Any structured answer proves the URL, client
 * ID and keys are accepted; network or auth failures throw.
 */
export async function testGatewayAction(): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("settings.manage");
    const tp = makePaymentsT(ctx.lang);
    const stored = await withUser(ctx.userId, (db) => one<Pick<GatewayRow, "base_url" | "vendor_id" | "api_key" | "api_secret">>(
      db, "select base_url, vendor_id, api_key, api_secret from public.payment_gateways where school_id = $1", [ctx.schoolId]));
    if (!stored) return { ok: false, message: tp("pset.testFail"), ts: Date.now() };
    let decrypted;
    try {
      decrypted = { ...stored, api_key: decryptSecret(stored.api_key) ?? "", api_secret: decryptSecret(stored.api_secret) ?? "" };
    } catch {
      return { ok: false, message: `${tp("pset.testFail")} (PAYMENT_SECRET_KEY mismatch — refusing to use credentials)`, ts: Date.now() };
    }
    try {
      await testConnectivity(toAzamPayConfig(decrypted));
      return { ok: true, message: tp("pset.testOk"), ts: Date.now() };
    } catch (e) {
      return { ok: false, message: `${tp("pset.testFail")} (${(e as Error).message})`, ts: Date.now() };
    }
  });
}
