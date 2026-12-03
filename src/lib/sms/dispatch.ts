import "server-only";
import { withUser } from "@/lib/db"; // 🟢 Use secure role wrapper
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

// 🟢 PERMANENT FIX: Use a system user ID to trigger the secure `authenticated` role
const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
const MAX_BATCH_SIZE = 15; // Limits execution time to safely fit within Vercel's 60s limit

export async function dispatchSmsOutbox(max = Number(process.env.SMS_DISPATCH_LIMIT ?? 15)): Promise<SmsDispatchSummary> {
  const cfg = beemSmsConfig();
  if (!smsDispatchEnabled()) return { enabled: false, scanned: 0, sent: 0, failed: 0, skipped: 0, recovered: 0, missingPhone: 0, invalidPhone: 0 };
  if (!cfg) throw new Error("Beem SMS credentials are not configured (BEEM_API_KEY, BEEM_SECRET_KEY, BEEM_SENDER_ID)");

  const cap = Math.min(Math.max(Math.floor(Number.isFinite(max) ? max : 15), 1), MAX_BATCH_SIZE);

  return withUser(SYSTEM_USER_ID, async (db) => {
    const recovered = (await db.query<{ recover_stale_sms: number }>("select public.recover_stale_sms(30, 3) as recover_stale_sms")).rows[0]?.recover_stale_sms ?? 0;
    
    const claimed = (await db.query<{
      id: string; school_id: string; guardian_id: string | null; student_id: string | null;
      body: string; phone: string; recipient_name: string;
    }>("select id, school_id, guardian_id, student_id, body, phone, recipient_name from public.claim_sms_outbox($1)", [cap])).rows;

    let sent = 0, failed = 0, skipped = 0, missingPhone = 0, invalidPhone = 0;

    // 🟢 PERMANENT FIX: Process in parallel with Promise.allSettled to prevent sequential timeout
    await Promise.allSettled(claimed.map(async (m) => {
      const digits = toInternationalDigits(m.phone);
      if (!m.phone?.trim()) {
        missingPhone += 1;
        await db.query("select public.report_sms_delivery($1, false, $2)", [m.id, "No phone number recorded for this guardian"]);
        failed += 1;
        return;
      }
      if (!digits) {
        invalidPhone += 1;
        await db.query("select public.report_sms_delivery($1, false, $2)", [m.id, "Invalid phone number format"]);
        failed += 1;
        return;
      }
      try {
        const result = await beemSendSms(cfg, { to: digits, message: m.body, clientId: m.id });
        await db.query("select public.report_sms_delivery($1, true, null, $2)", [m.id, result.requestId]);
        sent += 1;
      } catch (e) {
        // 🟢 PERMANENT FIX: Sanitize error messages before storing them
        const rawErr = (e as Error).message;
        const safeErr = rawErr.length > 150 ? rawErr.slice(0, 147) + "..." : rawErr;
        console.error("[sms] send failed", { messageId: m.id, error: safeErr });
        await db.query("select public.report_sms_delivery($1, false, $2)", [m.id, `Gateway rejected: ${safeErr.replace(/[^\w\s\-.,]/g, '')}`]);
        failed += 1;
      }
    }));

    return { enabled: true, scanned: claimed.length, sent, failed, skipped, recovered, missingPhone, invalidPhone };
  });
}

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

export async function sendSetupLinkSms(userId: string, link: string): Promise<{ ok: boolean; detail?: string }> {
  return withUser(SYSTEM_USER_ID, async (db) => { // 🟢 Use secure role wrapper
    const row = (await db.query<{ phone: string | null; full_name: string | null }>(
      "select p.phone, p.full_name from public.profiles p where p.id = $1", [userId])).rows[0];
    if (!row?.phone) return { ok: false, detail: "No owner phone number saved; send the link manually." };
    return sendTransactionalSms(row.phone, `Karibu ShuleDesk${row.full_name ? ` ${row.full_name.split(" ")[0]}` : ""}. Set your password here (one-time link, valid 72 hours): ${link}`, `setup-${userId}`);
  });
}