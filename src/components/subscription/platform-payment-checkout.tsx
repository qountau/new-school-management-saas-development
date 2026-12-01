"use client";

import { useState, useEffect, useCallback } from "react";

type Invoice = {
  id: string;
  invoice_number: string;
  total_amount: string;
  currency: string;
  period_start: string;
  period_end: string;
  plan_key: string;
  billing_cycle: string;
};

type CheckoutResult = {
  ok: boolean;
  order_id?: string;
  public_token?: string;
  provider?: string;
  error?: string;
};

type StatusResult = {
  status: string;
  order_id: string;
  invoice_number: string | null;
  receipt_number: string | null;
  amount: string;
  currency: string;
  provider: string | null;
};

const PROVIDERS = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"];

export function PlatformPaymentCheckout({
  invoices,
  schoolId,
}: {
  invoices: Invoice[];
  schoolId: string;
}) {
  const [selectedInvoice, setSelectedInvoice] = useState(invoices[0]?.id ?? "");
  const [provider, setProvider] = useState(PROVIDERS[0]);
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [polling, setPolling] = useState(false);
  const [paymentStatus, setPaymentStatus] = useState<StatusResult | null>(null);

  const inv = invoices.find((i) => i.id === selectedInvoice);

  const pollStatus = useCallback(async (token: string) => {
    setPolling(true);
    let attempts = 0;
    const maxAttempts = 30; // poll for ~5 minutes (every 10s)

    const poll = async () => {
      if (attempts >= maxAttempts) {
        setPolling(false);
        return;
      }
      attempts++;
      try {
        const resp = await fetch(`/api/payments/platform/status/${token}`);
        if (resp.ok) {
          const data: StatusResult = await resp.json();
          setPaymentStatus(data);
          if (data.status === "paid" || data.status === "failed" || data.status === "cancelled" || data.status === "expired") {
            setPolling(false);
            return;
          }
        }
      } catch { /* retry */ }
      setTimeout(poll, 10000);
    };
    poll();
  }, []);

  useEffect(() => {
    return () => { setPolling(false); };
  }, []);

  async function handlePay() {
    if (!selectedInvoice || !phone) return;
    setLoading(true);
    setResult(null);
    setPaymentStatus(null);

    try {
      const resp = await fetch("/api/payments/platform/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          school_id: schoolId,
          invoice_id: selectedInvoice,
          phone,
          mno_provider: provider,
        }),
      });
      const data: CheckoutResult = await resp.json();
      setResult(data);

      if (data.ok && data.public_token) {
        pollStatus(data.public_token);
      }
    } catch {
      setResult({ ok: false, error: "Network error" });
    } finally {
      setLoading(false);
    }
  }

  if (invoices.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
        No outstanding subscription invoices. Your subscription is current.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Invoice selection */}
      {invoices.length > 1 && (
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-600">Invoice</label>
          <select
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
            value={selectedInvoice}
            onChange={(e) => setSelectedInvoice(e.target.value)}
          >
            {invoices.map((i) => (
              <option key={i.id} value={i.id}>
                {i.invoice_number} — {i.currency} {i.total_amount} ({i.billing_cycle}, {i.period_start} → {i.period_end})
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Amount display */}
      {inv && (
        <div className="rounded-md bg-blue-50 px-4 py-3">
          <div className="text-xs text-blue-600">Amount due</div>
          <div className="text-lg font-semibold text-blue-900">{inv.currency} {Number(inv.total_amount).toLocaleString()}</div>
          <div className="text-xs text-blue-500">{inv.plan_key} · {inv.billing_cycle} · {inv.period_start} → {inv.period_end}</div>
        </div>
      )}

      {/* Provider selection */}
      <div>
        <label className="mb-1 block text-xs font-medium text-gray-600">Mobile money provider</label>
        <div className="flex flex-wrap gap-2">
          {PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              className={`rounded-md border px-3 py-1.5 text-sm transition ${
                provider === p
                  ? "border-blue-600 bg-blue-600 text-white"
                  : "border-gray-300 bg-white text-gray-700 hover:border-gray-400"
              }`}
              onClick={() => setProvider(p)}
            >
              {p}
            </button>
          ))}
        </div>
      </div>

      {/* Phone number */}
      <div>
        <label className="mb-1 block text-xs font-medium text-gray-600">Phone number</label>
        <input
          type="tel"
          className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
          placeholder="e.g. 0712 345 678 or +255 712 345 678"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
      </div>

      {/* Pay button */}
      <button
        type="button"
        disabled={loading || !phone || polling}
        className="w-full rounded-md bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        onClick={handlePay}
      >
        {loading ? "Initiating payment..." : polling ? "Waiting for payment confirmation..." : `Pay ${inv?.currency} ${Number(inv?.total_amount ?? 0).toLocaleString()}`}
      </button>

      {/* Error display */}
      {result && !result.ok && (
        <div className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">
          {result.error || "Payment failed"}
        </div>
      )}

      {/* Pending display */}
      {result?.ok && polling && (
        <div className="rounded-md bg-yellow-50 px-4 py-3 text-sm text-yellow-800">
          <div className="font-medium">Payment initiated</div>
          <div className="mt-1">Check your phone for the {result.provider} payment prompt. Approve it to complete payment.</div>
          <div className="mt-2 text-xs text-yellow-600">Order: {result.order_id} · Polling for confirmation...</div>
        </div>
      )}

      {/* Status display */}
      {paymentStatus && (
        <div className={`rounded-md px-4 py-3 text-sm ${
          paymentStatus.status === "paid"
            ? "bg-green-50 text-green-800"
            : paymentStatus.status === "failed" || paymentStatus.status === "cancelled" || paymentStatus.status === "expired"
            ? "bg-red-50 text-red-700"
            : "bg-gray-50 text-gray-700"
        }`}>
          {paymentStatus.status === "paid" && (
            <>
              <div className="font-medium">✅ Payment confirmed</div>
              <div className="mt-1">Your subscription has been renewed.</div>
              {paymentStatus.receipt_number && (
                <div className="mt-1 text-xs">Receipt: {paymentStatus.receipt_number}</div>
              )}
              {paymentStatus.invoice_number && (
                <div className="mt-1 text-xs">Invoice: {paymentStatus.invoice_number}</div>
              )}
              <div className="mt-1 text-xs">Amount: {paymentStatus.currency} {Number(paymentStatus.amount).toLocaleString()}</div>
            </>
          )}
          {(paymentStatus.status === "failed" || paymentStatus.status === "cancelled" || paymentStatus.status === "expired") && (
            <>
              <div className="font-medium">Payment {paymentStatus.status}</div>
              <div className="mt-1">The payment was not completed. You can try again.</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
