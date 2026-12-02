/**
 * Pure decision logic for platform-payment reconciliation (no I/O, unit-tested).
 *
 * Nothing here trusts the browser or the webhook body: the ONLY input that can
 * lead to settlement is the provider's own transaction-status response, checked
 * against the order (amount AND currency AND a provider transaction identifier).
 */
import { toCents } from "@/lib/fees/money";
import type { TransactionStatusResponse } from "./azampay/types";
import { mapAzamPayStatus } from "./azampay/types";

export type OrderFacts = { amount: string; currency: string };

export type UnverifiableReason = "amount-mismatch" | "currency-mismatch" | "currency-missing" | "no-identifier";

export type ProviderVerdict =
  | { kind: "paid"; amount: string; currency: string; reference: string | null; transId: string | null }
  | {
      kind: "paid_unverifiable"; reason: UnverifiableReason;
      amount: string | null; currency: string | null; reference: string | null; transId: string | null;
    }
  | { kind: "failed"; message: string }
  | { kind: "pending"; providerStatus: string };

/** Fields that may be persisted/logged from a provider response (allow-list = redaction). */
export function redactProviderResponse(resp: TransactionStatusResponse): Record<string, unknown> {
  const e = resp.data?.[0];
  return {
    success: resp.success,
    status: e?.status ?? null,
    amount: e?.amount ?? null,
    currency: e?.currency ?? null,
    transactionId: e?.transactionId ?? null,
    pgReferenceId: e?.pgReferenceId ?? null,
  };
}

function sameAmount(a: string, b: string): boolean {
  try { return toCents(a) === toCents(b); } catch { return false; }
}

export function evaluateProviderStatus(order: OrderFacts, resp: TransactionStatusResponse): ProviderVerdict {
  const e = resp.data?.[0];
  const rawStatus = e?.status ?? "unknown";
  const outcome = mapAzamPayStatus(rawStatus);
  if (outcome === "failed") return { kind: "failed", message: String(e?.message ?? rawStatus).slice(0, 200) };
  if (outcome !== "paid") return { kind: "pending", providerStatus: String(rawStatus).slice(0, 60) };

  const amount = e?.amount === undefined || e.amount === null || String(e.amount).trim() === "" ? null : String(e.amount).trim();
  const currency = e?.currency ? String(e.currency).trim().toUpperCase() : null;
  const reference = e?.pgReferenceId ?? null;
  const transId = e?.transactionId ?? null;
  const base = { amount, currency, reference, transId };

  if (!reference && !transId) return { kind: "paid_unverifiable", reason: "no-identifier", ...base };
  if (amount === null || !sameAmount(amount, order.amount)) return { kind: "paid_unverifiable", reason: "amount-mismatch", ...base };
  // Currency must come from the PROVIDER; the order's own currency is never assumed.
  if (!currency) return { kind: "paid_unverifiable", reason: "currency-missing", ...base };
  if (currency !== order.currency) return { kind: "paid_unverifiable", reason: "currency-mismatch", ...base };
  return { kind: "paid", amount: order.amount, currency, reference, transId };
}

// ---------------------------------------------------------------------------
// Bounded provider traffic: one worker run never exceeds its budget.
// ---------------------------------------------------------------------------
export type RunBudget = { maxCalls: number; minGapMs: number; deadlineMs: number };

export const DEFAULT_RUN_BUDGET: RunBudget = { maxCalls: 40, minGapMs: 250, deadlineMs: 45_000 };

export function createRunLimiter(
  budget: RunBudget,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = {
    now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  },
) {
  const start = clock.now();
  let calls = 0;
  let last = 0;
  return {
    /** Resolves true when a provider call may be made now, false when the budget is spent. */
    async acquire(): Promise<boolean> {
      if (calls >= budget.maxCalls) return false;
      const elapsed = clock.now() - start;
      if (elapsed >= budget.deadlineMs) return false;
      const wait = last === 0 ? 0 : Math.max(0, budget.minGapMs - (clock.now() - last));
      if (wait > 0) {
        if (elapsed + wait >= budget.deadlineMs) return false;
        await clock.sleep(wait);
      }
      last = clock.now();
      calls++;
      return true;
    },
    get calls() { return calls; },
  };
}

/** Minimum gap between browser-triggered provider checks of one order. */
export const MIN_BROWSER_POLL_GAP_SECONDS = 8;

/** Mirrors SQL platform_next_check_delay() so UI copy and tests agree with the database. */
export function nextCheckDelaySeconds(attempts: number, status: string): number {
  if (status === "expired") return 1800;
  if (attempts < 3) return 30;
  if (attempts < 6) return 60;
  if (attempts < 10) return 120;
  if (attempts < 15) return 300;
  return 900;
}

/** Stable log category only; provider bodies, URLs, references and raw messages are never logged. */
export function reconciliationErrorCategory(error:unknown):"provider_error"|"timeout"|"unexpected"{
  const name=error instanceof Error?error.name:"";
  if(name==="AbortError")return"timeout";
  if(name==="AzamPayError")return"provider_error";
  return"unexpected";
}
