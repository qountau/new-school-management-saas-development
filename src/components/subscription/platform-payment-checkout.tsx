"use client";

import { useState, useEffect, useCallback, useRef } from "react";

type Invoice = {
  id: string; invoice_number: string; total_amount: string; currency: string;
  period_start: string; period_end: string; plan_key: string; billing_cycle: string;
};

type CheckoutResult = { ok: boolean; order_id?: string; public_token?: string; provider?: string; error?: string };

type StatusResult = {
  status: string; order_id: string; invoice_number: string | null; receipt_number: string | null;
  amount: string; currency: string; provider: string | null;
  /** The SERVER is still verifying with the provider; the browser is not required. */
  reconciling: boolean; next_check_at: string | null; check_attempts: number;
  window_ends_at: string | null;
  /** A genuine charge arrived after the order closed and awaits staff review. */
  late_payment_review: "pending_review" | "applied" | "refund_required" | "dismissed" | null;
};

const PROVIDERS = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"];
const POLL_MS = 10_000;            // matches the server cooldown (8s); extra polls are harmless
const MAX_POLLS = 30;              // ~5 min of live updates; the server keeps going afterwards
const STORAGE = (schoolId: string) => `shuledesk:platform-order:${schoolId}`;
const TERMINAL = ["paid", "failed", "cancelled", "expired"];

/**
 * C11-01: how long a stored capability token may outlive its checkout.
 *
 * The token is kept for PENDING-PAYMENT RECOVERY — a parent who closes the tab while the
 * mobile-money prompt is open must find their order again, and a late payment must land on the
 * order it belongs to instead of being refunded as unmatched. That is why an `expired` order
 * deliberately KEEPS the token.
 *
 * The server refuses the token once the order has been closed for 24 hours
 * (`public_platform_order`), so keeping it longer only leaves the previous user's school id,
 * invoice number and amount sitting on a shared device with no way to clear them by signing
 * out. Past that window we drop it.
 */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** True when a stored token can no longer answer, so it should not stay on this device. */
export function tokenIsSpent(order: { status: string; window_ends_at: string | null }): boolean {
  if (!TERMINAL.includes(order.status)) return false;
  // `paid` is cleared by the caller (the receipt stays available on the subscription page).
  if (order.status !== "expired") return true;
  if (!order.window_ends_at) return false; // no window recorded: let the server decide
  const ended = Date.parse(order.window_ends_at);
  if (Number.isNaN(ended)) return false;
  return Date.now() - ended > RECOVERY_WINDOW_MS;
}

export function PlatformPaymentCheckout({ invoices, schoolId }: { invoices: Invoice[]; schoolId: string }) {
  const [selectedInvoice, setSelectedInvoice] = useState(invoices[0]?.id ?? "");
  const [provider, setProvider] = useState(PROVIDERS[0]);
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [polling, setPolling] = useState(false);
  const [livePollingEnded, setLivePollingEnded] = useState(false);
  const [paymentStatus, setPaymentStatus] = useState<StatusResult | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const inv = invoices.find((i) => i.id === selectedInvoice);

  const stop = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };

  const fetchOnce = useCallback(async (token: string, mode: "poll" | "read"): Promise<StatusResult | null> => {
    try {
      const resp = mode === "poll"
        ? await fetch("/api/payments/platform/poll-status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public_token: token }) })
        : await fetch(`/api/payments/platform/status/${token}`, { cache: "no-store" });
      if (!resp.ok) return null;
      const data: StatusResult = await resp.json();
      if (alive.current) setPaymentStatus(data);
      return data;
    } catch { return null; }
  }, []);

  const pollStatus = useCallback((token: string) => {
    stop();
    setPolling(true);
    setLivePollingEnded(false);
    let attempts = 0;
    const tick = async () => {
      if (!alive.current) return;
      if (attempts >= MAX_POLLS) { setPolling(false); setLivePollingEnded(true); return; }
      attempts++;
      const data = await fetchOnce(token, "poll");
      if (data && TERMINAL.includes(data.status)) {
        setPolling(false);
        // `expired` keeps the token so a late payment can be matched — but only for the
        // recovery window; after it the token answers 404 and must not linger (C11-01).
        if (data.status !== "expired" || data.late_payment_review || tokenIsSpent(data)) {
          localStorage.removeItem(STORAGE(schoolId));
        }
        return;
      }
      timer.current = setTimeout(tick, POLL_MS);
    };
    void tick();
  }, [fetchOnce, schoolId]);

  // PENDING-PAYMENT RECOVERY: after a reload / closed tab, resume from the stored order.
  useEffect(() => {
    alive.current = true;
    const token = typeof window !== "undefined" ? localStorage.getItem(STORAGE(schoolId)) : null;
    if (token) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resumes a server-side pending payment from external (browser) storage on mount
      void fetchOnce(token, "read").then((d) => {
        if (!d) { localStorage.removeItem(STORAGE(schoolId)); return; }
        if (d.status === "pending" || d.status === "processing") pollStatus(token);
        else if (TERMINAL.includes(d.status) && (d.status !== "expired" || tokenIsSpent(d))) {
          localStorage.removeItem(STORAGE(schoolId));
        }
      });
    }
    return () => { alive.current = false; stop(); };
  }, [schoolId, fetchOnce, pollStatus]);

  async function handlePay() {
    if (!selectedInvoice || !phone) return;
    setLoading(true); setResult(null); setPaymentStatus(null);
    try {
      const resp = await fetch("/api/payments/platform/checkout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ school_id: schoolId, invoice_id: selectedInvoice, phone, mno_provider: provider }),
      });
      const data: CheckoutResult = await resp.json();
      setResult(data);
      if (data.ok && data.public_token) {
        localStorage.setItem(STORAGE(schoolId), data.public_token);
        pollStatus(data.public_token);
      }
    } catch { setResult({ ok: false, error: "Network error" }); }
    finally { setLoading(false); }
  }

  async function checkNow() {
    const token = localStorage.getItem(STORAGE(schoolId)) ?? "";
    if (!token) return;
    const d = await fetchOnce(token, "poll");
    if (d && (d.status === "pending" || d.status === "processing")) pollStatus(token);
  }

  if (invoices.length === 0 && !paymentStatus) {
    return <div className="rounded-lg border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">No outstanding subscription invoices. Your subscription is current.</div>;
  }

  const s = paymentStatus;
  const awaiting = !!s && (s.status === "pending" || s.status === "processing");

  return (
    <div className="space-y-4">
      {invoices.length > 1 && (
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-600" htmlFor="plat-invoice">Invoice</label>
          <select id="plat-invoice" className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm" value={selectedInvoice} onChange={(e) => setSelectedInvoice(e.target.value)}>
            {invoices.map((i) => (
              <option key={i.id} value={i.id}>{i.invoice_number} — {i.currency} {i.total_amount} ({i.billing_cycle}, {i.period_start} → {i.period_end})</option>
            ))}
          </select>
        </div>
      )}

      {inv && (
        <div className="rounded-md bg-blue-50 px-4 py-3">
          <div className="text-xs text-blue-600">Amount due</div>
          <div className="text-lg font-semibold text-blue-900">{inv.currency} {Number(inv.total_amount).toLocaleString()}</div>
          <div className="text-xs text-blue-500">{inv.plan_key} · {inv.billing_cycle} · {inv.period_start} → {inv.period_end}</div>
        </div>
      )}

      <div>
        <span className="mb-1 block text-xs font-medium text-gray-600">Mobile money provider</span>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Mobile money provider">
          {PROVIDERS.map((p) => (
            <button key={p} type="button" aria-pressed={provider === p}
              className={`rounded-md border px-3 py-1.5 text-sm transition ${provider === p ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300 bg-white text-gray-700 hover:border-gray-400"}`}
              onClick={() => setProvider(p)}>{p}</button>
          ))}
        </div>
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium text-gray-600" htmlFor="plat-phone">Phone number</label>
        <input id="plat-phone" type="tel" className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm" placeholder="e.g. 0712 345 678 or +255 712 345 678" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </div>

      <button type="button" disabled={loading || !phone || polling || awaiting}
        className="w-full rounded-md bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        onClick={handlePay}>
        {loading ? "Initiating payment..." : polling || awaiting ? "Waiting for payment confirmation..." : `Pay ${inv?.currency} ${Number(inv?.total_amount ?? 0).toLocaleString()}`}
      </button>

      {result && !result.ok && <div role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">{result.error || "Payment failed"}</div>}

      {awaiting && (
        <div role="status" aria-live="polite" className="rounded-md bg-yellow-50 px-4 py-3 text-sm text-yellow-800">
          <div className="font-medium">Payment pending</div>
          {!livePollingEnded ? (
            <div className="mt-1">Check your phone for the {s?.provider ?? result?.provider} prompt and approve it. This page updates automatically.</div>
          ) : (
            <>
              <div className="mt-1">We are still confirming your payment. You do not need to keep this page open — our servers keep checking with {s?.provider ?? "your provider"} and your subscription renews automatically once the payment is confirmed. Do not pay again.</div>
              <button type="button" onClick={checkNow} className="mt-2 rounded border border-yellow-600 px-3 py-1 text-xs text-yellow-900">Check now</button>
            </>
          )}
          <div className="mt-2 text-xs text-yellow-700">
            Order {s?.order_id}
            {s?.next_check_at ? ` · next automatic check ${new Date(s.next_check_at).toLocaleTimeString()}` : ""}
            {s ? ` · checks so far: ${s.check_attempts}` : ""}
          </div>
        </div>
      )}

      {s && s.status === "paid" && (
        <div role="status" className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-800">
          <div className="font-medium">✅ Payment confirmed</div>
          <div className="mt-1">Your subscription has been renewed.</div>
          {s.receipt_number && <div className="mt-1 text-xs">Receipt: {s.receipt_number}</div>}
          {s.invoice_number && <div className="mt-1 text-xs">Invoice: {s.invoice_number}</div>}
          <div className="mt-1 text-xs">Amount: {s.currency} {Number(s.amount).toLocaleString()}</div>
        </div>
      )}

      {s && TERMINAL.includes(s.status) && s.status !== "paid" && (
        s.late_payment_review ? (
          <div role="status" className="rounded-md bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <div className="font-medium">Payment received — under review</div>
            <div className="mt-1">
              {s.late_payment_review === "pending_review" && "Your payment arrived after this checkout had closed. It has not been lost: our team will match it to your invoice and confirm by email. Please do not pay again."}
              {s.late_payment_review === "applied" && "Your late payment has been applied to your invoice. Refresh the page to see your renewed subscription."}
              {s.late_payment_review === "refund_required" && "Your late payment could not be applied and is being refunded to your mobile money account."}
              {s.late_payment_review === "dismissed" && "This payment was reviewed and closed by our team. Contact support if you believe this is a mistake."}
            </div>
            <div className="mt-2 text-xs">Order {s.order_id} · {s.currency} {Number(s.amount).toLocaleString()}</div>
          </div>
        ) : (
          <div role="status" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">
            <div className="font-medium">Payment {s.status}</div>
            <div className="mt-1">The payment was not completed.{s.reconciling ? " If you approved it on your phone after this point, it is detected automatically and queued for review — do not pay twice." : ""} You can try again.</div>
          </div>
        )
      )}
    </div>
  );
}
