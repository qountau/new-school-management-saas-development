// Beem Africa SMS client (server-only). See https://beem.africa/blog/how-to-send-bulk-sms-without-breaking-a-sweat/
import "server-only";

const BASE_URL = "https://apisms.beem.africa";
const TIMEOUT_MS = 15_000;

export type BeemSmsConfig = {
  apiKey: string;
  secretKey: string;
  senderId: string;
};

export type BeemSendResult = {
  requestId: string | null;
  raw: Record<string, unknown> | null;
};

export function beemSmsConfig(): BeemSmsConfig | null {
  const apiKey = process.env.BEEM_API_KEY?.trim();
  // The demo integration refers to BEEM_SECRET_KEY; some setups use BEEM_API_SECRET. Accept both.
  const secretKey = (process.env.BEEM_SECRET_KEY ?? process.env.BEEM_API_SECRET)?.trim();
  const senderId = process.env.BEEM_SENDER_ID?.trim();
  if (!apiKey || !secretKey || !senderId) return null;
  if (senderId.length > 11) return null;
  return { apiKey, secretKey, senderId };
}

export function smsDispatchEnabled(): boolean {
  return process.env.SMS_DISPATCH_ENABLED?.trim().toLowerCase() === "on";
}

export async function beemSendSms(cfg: BeemSmsConfig, input: { to: string; message: string; clientId: string }): Promise<BeemSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/v1/send`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${cfg.apiKey}:${cfg.secretKey}`).toString("base64")}`,
      },
      body: JSON.stringify({
        source_addr: cfg.senderId,
        schedule_time: "",
        encoding: /[^\u0000-\u007F]/.test(input.message) ? 8 : 0,
        message: input.message.slice(0, 600),
        recipients: [{ recipient_id: input.clientId, dest_addr: input.to }],
      }),
    });
    const text = await res.text();
    let raw: Record<string, unknown> | null = null;
    try {
      raw = text ? JSON.parse(text) as Record<string, unknown> : null;
    } catch {
      raw = null;
    }
    if (!res.ok) {
      const detail = (raw && (raw.message ?? raw.error ?? raw.description)) ? String(raw.message ?? raw.error ?? raw.description) : text.slice(0, 200) || res.statusText;
      throw new Error(`Beem ${res.status}: ${detail}`);
    }
    const requestId = raw && (raw.request_id ?? raw.requestId ?? raw.message_id) != null ? String(raw.request_id ?? raw.requestId ?? raw.message_id) : null;
    return { requestId, raw };
  } finally {
    clearTimeout(timer);
  }
}
