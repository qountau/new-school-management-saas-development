/**
 * Preview calculator — the TypeScript mirror of public.compute_fee_lines().
 *
 * The specification lives in docs/finance/FEE_CALCULATION_SPEC.md and in the
 * header of supabase/migrations/20261130000013_fee_engine_v2.sql.  The database
 * function is authoritative for invoicing; tests/db/fee-engine.test.mjs proves
 * both produce identical line totals.
 */
import { FeeInputError, fromCents, maxCents, minCents, percentOf, toCents } from "./money";

export type DiscountKind = "sibling" | "early_payment" | "employee_child" | "staff" | "custom";
export const DISCOUNT_KINDS: readonly DiscountKind[] = ["sibling", "early_payment", "employee_child", "staff", "custom"];

export type FeeLine = {
  description: string;
  originalAmount: string;
  discountAmount: string;
  scholarshipAmount: string;
  netAmount: string;
  isCompulsory: boolean;
  billingCycle: string;
  feeItemId?: string;
  feeCategoryId?: string;
};

export type FeeBreakdown = {
  lines: FeeLine[];
  subtotal: string;
  totalDiscount: string;
  totalScholarship: string;
  totalPayable: string;
  siblingRank: number;
  currency: string;
};

export type FeeItemInput = {
  feeItemId: string;
  feeCategoryId: string;
  description: string;
  amount: string;
  isCompulsory: boolean;
  billingCycle: string;
};

export type DiscountRuleInput = {
  id: string;
  kind: DiscountKind;
  nthChild: number | null;
  discountType: "percentage" | "fixed";
  discountValue: string;
  maxAmount: string | null;
  feeCategoryIds: string[] | null;
  /** Required for kind 'early_payment'; forbidden otherwise. */
  earlyPaymentDays?: number | null;
};

/** An APPROVED, currently effective eligibility record (caller filters status/dates). */
export type EligibilityInput = {
  kind: "employee_child" | "staff" | "custom";
  discountRuleId: string | null;
};

export type ScholarshipInput = {
  id: string;
  discountType: "percentage" | "fixed" | "full";
  discountValue: string;
  maxAmount: string | null;
  feeCategoryIds: string[] | null;
};

export type CalculationInput = {
  /** Items in specification order (see compareFeeItems). */
  items: FeeItemInput[];
  optedInItemIds: Set<string>;
  customAmounts: Map<string, string>;
  /** Rules ordered by (created_at, id). */
  discountRules: DiscountRuleInput[];
  eligibility?: EligibilityInput[];
  /** Scholarships ordered by (created_at, id). */
  scholarships: ScholarshipInput[];
  siblingRank: number;
  currency: string;
};

/** Specification ordering of fee items: compulsory first, then category name, then id. */
export function compareFeeItems(
  a: { isCompulsory: boolean; categoryName: string; feeItemId: string },
  b: { isCompulsory: boolean; categoryName: string; feeItemId: string },
): number {
  if (a.isCompulsory !== b.isCompulsory) return a.isCompulsory ? -1 : 1;
  if (a.categoryName !== b.categoryName) return a.categoryName < b.categoryName ? -1 : 1;
  return a.feeItemId < b.feeItemId ? -1 : a.feeItemId > b.feeItemId ? 1 : 0;
}

export function validateRule(rule: DiscountRuleInput): void {
  if (!DISCOUNT_KINDS.includes(rule.kind)) throw new FeeInputError(`Unsupported discount kind: ${rule.kind}`);
  if (rule.kind === "early_payment") {
    if (!Number.isInteger(rule.earlyPaymentDays) || (rule.earlyPaymentDays as number) < 1 || (rule.earlyPaymentDays as number) > 365)
      throw new FeeInputError("early_payment rules need early_payment_days between 1 and 365");
  } else if (rule.earlyPaymentDays != null) {
    throw new FeeInputError("early_payment_days is only valid for early_payment rules");
  }
  if (rule.kind !== "sibling" && rule.nthChild !== null) throw new FeeInputError("nth_child is only valid for sibling rules");
  if (rule.nthChild !== null && (!Number.isInteger(rule.nthChild) || rule.nthChild < 2 || rule.nthChild > 10))
    throw new FeeInputError("nth_child must be between 2 and 10");
  const value = toCents(rule.discountValue);
  if (value <= 0n) throw new FeeInputError("Discount value must be positive");
  if (rule.discountType === "percentage" && value > 10_000n) throw new FeeInputError("Percentage discount cannot exceed 100");
  if (rule.maxAmount !== null && toCents(rule.maxAmount) <= 0n) throw new FeeInputError("max_amount must be positive");
}

function isEligible(rule: DiscountRuleInput, input: CalculationInput): boolean {
  switch (rule.kind) {
    case "sibling":
      return input.siblingRank >= 2 && (rule.nthChild === null || rule.nthChild === input.siblingRank);
    case "employee_child":
    case "staff":
      return (input.eligibility ?? []).some(
        (e) => e.kind === rule.kind && (e.discountRuleId === null || e.discountRuleId === rule.id),
      );
    case "custom":
      return (input.eligibility ?? []).some((e) => e.kind === "custom" && e.discountRuleId === rule.id);
    case "early_payment":
      return false; // never an invoice-time discount; see earlyPaymentDiscount()
  }
}

export function calculateFees(input: CalculationInput): FeeBreakdown {
  if (!Number.isInteger(input.siblingRank) || input.siblingRank < 1) throw new FeeInputError("siblingRank must be an integer >= 1");
  if (!/^[A-Z]{3}$/.test(input.currency)) throw new FeeInputError("currency must be a 3-letter code");
  input.discountRules.forEach(validateRule);

  const lines: FeeLine[] = [];
  let subtotal = 0n, totalDiscount = 0n, totalScholarship = 0n;
  const scholarshipUsed = new Map<string, bigint>(); // cumulative max_amount usage per scholarship

  for (const item of input.items) {
    if (!item.isCompulsory && !input.optedInItemIds.has(item.feeItemId)) continue;
    const amount = toCents(input.customAmounts.get(item.feeItemId) ?? item.amount);
    if (amount < 0n) throw new FeeInputError("Fee amount must not be negative");

    let discount = 0n;
    for (const rule of input.discountRules) {
      if (rule.feeCategoryIds && !rule.feeCategoryIds.includes(item.feeCategoryId)) continue;
      if (!isEligible(rule, input)) continue;
      let d = rule.discountType === "percentage" ? percentOf(amount, rule.discountValue) : toCents(rule.discountValue);
      if (rule.maxAmount !== null) d = minCents(d, toCents(rule.maxAmount)); // each rule capped by ITS OWN max
      discount += d;
    }
    discount = minCents(discount, amount);

    const base = amount - discount;
    let scholarship = 0n;
    for (const s of input.scholarships) {
      if (s.feeCategoryIds && !s.feeCategoryIds.includes(item.feeCategoryId)) continue;
      let v = s.discountType === "full" ? base : s.discountType === "percentage" ? percentOf(base, s.discountValue) : toCents(s.discountValue);
      if (s.maxAmount !== null) {
        v = minCents(v, maxCents(toCents(s.maxAmount) - (scholarshipUsed.get(s.id) ?? 0n), 0n));
      }
      v = minCents(v, base - scholarship);
      if (s.maxAmount !== null) scholarshipUsed.set(s.id, (scholarshipUsed.get(s.id) ?? 0n) + v);
      scholarship += v;
    }

    lines.push({
      description: item.description,
      originalAmount: fromCents(amount),
      discountAmount: fromCents(discount),
      scholarshipAmount: fromCents(scholarship),
      netAmount: fromCents(amount - discount - scholarship),
      isCompulsory: item.isCompulsory,
      billingCycle: item.billingCycle,
      feeItemId: item.feeItemId,
      feeCategoryId: item.feeCategoryId,
    });
    subtotal += amount;
    totalDiscount += discount;
    totalScholarship += scholarship;
  }

  return {
    lines,
    subtotal: fromCents(subtotal),
    totalDiscount: fromCents(totalDiscount),
    totalScholarship: fromCents(totalScholarship),
    totalPayable: fromCents(subtotal - totalDiscount - totalScholarship),
    siblingRank: input.siblingRank,
    currency: input.currency,
  };
}
