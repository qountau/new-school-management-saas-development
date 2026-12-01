// SMS outbox dispatcher (server-only). Claims queued rows with FOR UPDATE SKIP LOCKED,
// sends them through Beem, and reports per-message delivery back to the database.
import "server-only";
import { pool } from "@/db";
import { toInternationalDigits } from "@/lib/phone";
import { beemSendSms, beemSmsConfig, smsDispatchEnabled } from "./beem";

export type SmsDispatchSummary = {
  enabled: boolean;
  scanned: number;
  sent: number;
  failed: number;
  skipped: number;
  recovered: number;
  missingPhone: number;
  invalidPhone: number;
};

export function smsDispatchConfigured(): boolean {
  return smsDispatchEnabled() && beemSmsConfig() !== null;
}

export async function dispatchSmsOutbox(max = Number(process.env.SMS_DISPATCH_LIMIT ?? 50)): Promise<SmsDispatchSummary> {
  const cfg = beemSmsConfig();
  if (!smsDispatchEnabled()) return { enabled: false, scanned: 0, sent: 0, failed: 0, skipped: 0, recovered: 0, missingPhone: 0, invalidPhone: 0 };
  if (!cfg) throw new Error("Beem SMS credentials are not configured (BEEM_API_KEY, BEEM_SECRET_KEY, BEEM_SENDER_ID)");

  const cap = Math.min(Math.max(Math.floor(Number.isFinite(max) ? max : 50), 1), 200);
  const recovered = (await pool.query<{ recover_stale_sms: number }>("select public.recover_stale_sms(30, 3) as recover_stale_sms")).rows[0]?.recover_stale_sms ?? 0;
  const claimed = (await pool.query<{
    id: string; school_id: string; guardian_id: string | null; student_id: string | null;
    body: string; phone: string; recipient_name: string;
  }>("select id, school_id, guardian_id, student_id, body, phone, recipient_name from public.claim_sms_outbox($1)", [cap])).rows;

  let sent = 0, failed = 0, skipped = 0, missingPhone = 0, invalidPhone = 0;
  for (const m of claimed) {
    const digits = toInternationalDigits(m.phone);
    if (!m.phone?.trim()) {
      missingPhone += 1;
      await pool.query("select public.report_sms_delivery($1, false, $2)", [m.id, "No phone number recorded for this guardian"]);
      failed += 1;
      continue;
    }
    if (!digits) {
      invalidPhone += 1;
      await pool.query("select public.report_sms_delivery($1, false, $2)", [m.id, "Invalid phone number format"]);
      failed += 1;
      continue;
    }
    try {
      const result = await beemSendSms(cfg, { to: digits, message: m.body, clientId: m.id });
      await pool.query("select public.report_sms_delivery($1, true, null, $2)", [m.id, result.requestId]);
      sent += 1;
    } catch (e) {
      console.error("[sms] send failed", { messageId: m.id, error: (e as Error).message });
      await pool.query("select public.report_sms_delivery($1, false, $2)", [m.id, (e as Error).message]);
      failed += 1;
    }
  }
  return { enabled: true, scanned: claimed.length, sent, failed, skipped, recovered, missingPhone, invalidPhone };
}

/** One-off transactional SMS (setup/reset links). Requires Beem credentials, but not the outbox dispatcher toggle. */
export async function sendTransactionalSms(to: string, message: string, clientId: string): Promise<{ ok: boolean; detail?: string }> {
  const cfg = beemSmsConfig();
  if (!cfg) return { ok: false, detail: "Beem SMS is not configured" };
  const digits = toInternationalDigits(to);
  if (!digits) return { ok: false, detail: "Invalid phone number" };
  try {
    await beemSendSms(cfg, { to: digits, message, clientId });
    return { ok: true };
  } catch (e) {
    console.error("[sms] transactional send failed", (e as Error).message);
    return { ok: false, detail: "SMS send failed" };
  }
}

/** Looks up a user's profile phone and sends a one-time setup link. Does not throw. */
export async function sendSetupLinkSms(userId: string, link: string): Promise<{ ok: boolean; detail?: string }> {
  const row = (await pool.query<{ phone: string | null; full_name: string | null }>(
    "select p.phone, p.full_name from public.profiles p where p.id = $1", [userId])).rows[0];
  if (!row?.phone) return { ok: false, detail: "No owner phone number saved; send the link manually." };
  return sendTransactionalSms(row.phone, `Karibu ShuleDesk${row.full_name ? ` ${row.full_name.split(" ")[0]}` : ""}. Set your password here (one-time link, valid 72 hours): ${link}`, `setup-${userId}`);
}
