/**
 * Time-based fee rules: billing-period eligibility, late-fee periods,
 * early-payment discount and installment schedules.  Each function mirrors a
 * SQL counterpart in 20261130000013_fee_engine_v2.sql.
 */
import { FeeInputError, fromCents, maxCents, minCents, percentOf, toCents } from "./money";

// ---------- date helpers (UTC, YYYY-MM-DD) ----------------------------------
const ISO = /^\d{4}-\d{2}-\d{2}$/;
function parse(d: string): Date {
  if (!ISO.test(d)) throw new FeeInputError(`Invalid date: ${d}`);
  const dt = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) throw new FeeInputError(`Invalid date: ${d}`);
  return dt;
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
export function addDays(d: string, n: number): string {
  const dt = parse(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return iso(dt);
}
/** PostgreSQL-compatible month addition (clamps to month end). */
export function addMonths(d: string, n: number): string {
  const dt = parse(d);
  const day = dt.getUTCDate();
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + n);
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(day, last));
  return iso(dt);
}
export function daysBetween(from: string, to: string): number {
  return Math.round((parse(to).getTime() - parse(from).getTime()) / 86_400_000);
}
/** Whole months elapsed from `from` to `to` (to >= from), like age() month component. */
function monthsBetween(from: string, to: string): number {
  const a = parse(from), b = parse(to);
  let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) m -= 1;
  return m;
}

// ---------- billing cycles (P1-12) --------------------------------------------
export type BillingCycle = "annual" | "term" | "monthly" | "one_time" | "custom";

export function billingPeriodKey(
  cycle: BillingCycle,
  ctx: { academicYearId: string; termId: string | null; on: string; customIntervalMonths?: number | null },
): string {
  const dt = parse(ctx.on);
  switch (cycle) {
    case "one_time": return "once";
    case "annual": return `Y:${ctx.academicYearId}`;
    case "term": return `T:${ctx.termId ?? "none"}`;
    case "monthly": return `M:${ctx.on.slice(0, 7)}`;
    case "custom": {
      const n = ctx.customIntervalMonths;
      if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 120) throw new FeeInputError("custom cycle needs 1-120 months");
      return `C:${Math.floor((dt.getUTCFullYear() * 12 + dt.getUTCMonth()) / (n as number))}`;
    }
    default: throw new FeeInputError(`Unknown billing cycle: ${cycle as string}`);
  }
}

/** True when the item may be billed now: its period key is not yet in the ledger. */
export function isBillableNow(itemId: string, periodKey: string, charged: ReadonlySet<string>): boolean {
  return !charged.has(`${itemId}|${periodKey}`);
}

// ---------- late fees (P1-10) -------------------------------------------------
export type LateFeeFrequency = "one_time" | "weekly" | "monthly";

/** The penalty period an overdue invoice is in on `on`, or null if not yet penalisable. */
export function lateFeePeriod(
  frequency: LateFeeFrequency, dueOn: string, graceDays: number, on: string,
): { key: string; start: string; end: string | null } | null {
  if (daysBetween(addDays(dueOn, graceDays), on) <= 0) return null; // due + grace must be < on
  const first = addDays(dueOn, graceDays + 1);
  if (frequency === "one_time") return { key: "once", start: first, end: null };
  if (frequency === "weekly") {
    const idx = Math.floor(daysBetween(first, on) / 7);
    const start = addDays(first, idx * 7);
    return { key: `weekly:${idx}`, start, end: addDays(start, 6) };
  }
  const idx = monthsBetween(first, on);
  return { key: `monthly:${idx}`, start: addMonths(first, idx), end: addDays(addMonths(first, idx + 1), -1) };
}

export function calculatePenalty(args: {
  type: "fixed" | "percentage"; value: string; maxPenalty: string | null;
  balance: string; existingPenalties: string;
}): string {
  const existing = toCents(args.existingPenalties);
  const base = maxCents(toCents(args.balance) - existing, 0n);
  let p = args.type === "fixed" ? toCents(args.value) : percentOf(base, args.value);
  if (args.maxPenalty !== null) p = minCents(p, toCents(args.maxPenalty) - existing);
  return fromCents(p > 0n ? p : 0n);
}

/** Dates on which a rule would fire if the cron ran daily from `from` to `to` (inclusive). */
export function simulateDailyRuns(
  frequency: LateFeeFrequency, dueOn: string, graceDays: number, from: string, to: string,
): string[] {
  const seen = new Set<string>();
  const fired: string[] = [];
  for (let d = from; daysBetween(d, to) >= 0; d = addDays(d, 1)) {
    const p = lateFeePeriod(frequency, dueOn, graceDays, d);
    if (p && !seen.has(p.key)) { seen.add(p.key); fired.push(d); }
  }
  return fired;
}

// ---------- early-payment discount --------------------------------------------
export function earlyPaymentDeadline(dueOn: string, earlyPaymentDays: number): string {
  return addDays(dueOn, -earlyPaymentDays);
}

/**
 * Discount to record when a payment lands.  Returns "0.00" unless payments so far
 * cover (amount due - discount) and the payment is on/before the deadline.
 */
export function earlyPaymentDiscount(args: {
  paidOn: string; dueOn: string; earlyPaymentDays: number;
  eligibleBase: string; type: "fixed" | "percentage"; value: string; maxAmount: string | null;
  balance: string;
}): string {
  if (daysBetween(args.paidOn, earlyPaymentDeadline(args.dueOn, args.earlyPaymentDays)) < 0) return "0.00";
  let d = args.type === "percentage" ? percentOf(toCents(args.eligibleBase), args.value) : toCents(args.value);
  if (args.maxAmount !== null) d = minCents(d, toCents(args.maxAmount));
  const bal = toCents(args.balance);
  if (d <= 0n || bal <= 0n || bal - d > 0n) return "0.00";
  return fromCents(minCents(d, bal));
}

// ---------- installments (P1-14) ----------------------------------------------
export type Installment = { installmentNumber: number; dueOn: string; amount: string };

/** Exact minor-unit allocation; the remainder goes to the LAST installments (same as SQL). */
export function generateInstallments(
  totalAmount: string, count: number, startDate: string, frequencyDays = 30,
): Installment[] {
  if (!Number.isInteger(count) || count < 1 || count > 24) throw new FeeInputError("Installment count must be 1-24");
  if (!Number.isInteger(frequencyDays) || frequencyDays < 1 || frequencyDays > 366) throw new FeeInputError("Interval must be 1-366 days");
  const total = toCents(totalAmount);
  if (total < BigInt(count)) throw new FeeInputError("Total is too small for this many installments");
  const n = BigInt(count);
  const base = total / n;
  const remainder = Number(total % n);
  const out: Installment[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      installmentNumber: i + 1,
      dueOn: addDays(startDate, i * frequencyDays),
      amount: fromCents(i >= count - remainder ? base + 1n : base),
    });
  }
  assertInstallmentsExact(totalAmount, out);
  return out;
}

/** Throws unless the installments add up EXACTLY to the invoice total. */
export function assertInstallmentsExact(total: string, schedule: { amount: string }[]): void {
  const sum = schedule.reduce((acc, s) => acc + toCents(s.amount), 0n);
  if (sum !== toCents(total)) throw new FeeInputError(`Installments (${fromCents(sum)}) must equal the invoice total (${total})`);
}

/** Waterfall allocation of confirmed payments over installments, oldest first. */
export function allocatePayments(
  schedule: { amount: string; dueOn: string }[], paid: string, today: string,
): { amount: string; paidTowards: string; outstanding: string; state: "paid" | "overdue" | "partially_paid" | "upcoming" }[] {
  let remaining = toCents(paid);
  return schedule.map((s) => {
    const amt = toCents(s.amount);
    const towards = minCents(amt, maxCents(remaining, 0n));
    remaining -= towards;
    const out = amt - towards;
    const state = out <= 0n ? "paid" : daysBetween(s.dueOn, today) > 0 ? "overdue" : towards > 0n ? "partially_paid" : "upcoming";
    return { amount: s.amount, paidTowards: fromCents(towards), outstanding: fromCents(out), state };
  });
}
