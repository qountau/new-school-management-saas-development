/**
 * Server-side fee calculation engine.
 *
 * Deterministic calculator that produces an explainable fee breakdown.
 * All arithmetic uses string-based decimal operations to match PostgreSQL
 * NUMERIC(14,2) precision.
 *
 * Calculation order:
 *   1. Base compulsory fees
 *   2. Optional charges (opted-in only)
 *   3. Eligible discounts (sibling, etc.)
 *   4. Scholarships/aid
 *   5. Net payable
 */

/** Exact decimal addition using integer cents to avoid floating-point errors. */
function toCents(amount: string | number): number {
  const s = typeof amount === "number" ? amount.toFixed(2) : String(amount);
  const [whole, frac = ""] = s.split(".");
  const fracPadded = (frac + "00").slice(0, 2);
  return parseInt(whole, 10) * 100 + parseInt(fracPadded, 10);
}

function fromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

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
  kind: string;
  nthChild: number | null;
  discountType: "percentage" | "fixed";
  discountValue: string;
  maxAmount: string | null;
  feeCategoryIds: string[] | null;
};

export type ScholarshipInput = {
  id: string;
  discountType: "percentage" | "fixed" | "full";
  discountValue: string;
  maxAmount: string | null;
  feeCategoryIds: string[] | null;
};

export type CalculationInput = {
  items: FeeItemInput[];
  optedInItemIds: Set<string>;
  customAmounts: Map<string, string>;
  discountRules: DiscountRuleInput[];
  scholarships: ScholarshipInput[];
  siblingRank: number;
  currency: string;
};

export function calculateFees(input: CalculationInput): FeeBreakdown {
  const lines: FeeLine[] = [];
  let subtotalCents = 0;
  let totalDiscountCents = 0;
  let totalScholarshipCents = 0;
  const scholarshipUsed = new Map<string, number>(); // track cumulative cap usage per scholarship

  for (const item of input.items) {
    // Skip optional items the student hasn't opted into
    if (!item.isCompulsory && !input.optedInItemIds.has(item.feeItemId)) {
      continue;
    }

    let amountCents = toCents(input.customAmounts.get(item.feeItemId) ?? item.amount);

    // Step 3: Apply discount rules
    let discountCents = 0;
    for (const rule of input.discountRules) {
      if (rule.feeCategoryIds && !rule.feeCategoryIds.includes(item.feeCategoryId)) continue;

      if (rule.kind === "sibling" && input.siblingRank >= 2) {
        if (rule.nthChild === null || rule.nthChild === input.siblingRank) {
          if (rule.discountType === "percentage") {
            discountCents += Math.round(amountCents * parseFloat(rule.discountValue) / 100);
          } else {
            discountCents += toCents(rule.discountValue);
          }
          if (rule.maxAmount) {
            const maxCents = toCents(rule.maxAmount);
            discountCents = Math.min(discountCents, maxCents);
          }
        }
      }
    }
    discountCents = Math.min(discountCents, amountCents);

    // Step 4: Apply scholarships
    let scholarshipCents = 0;
    const afterDiscountCents = amountCents - discountCents;
    for (const schol of input.scholarships) {
      if (schol.feeCategoryIds && !schol.feeCategoryIds.includes(item.feeCategoryId)) continue;

      let scholThisItem = 0;
      if (schol.discountType === "full") {
        scholThisItem = afterDiscountCents;
      } else if (schol.discountType === "percentage") {
        scholThisItem = Math.round(afterDiscountCents * parseFloat(schol.discountValue) / 100);
      } else {
        scholThisItem = toCents(schol.discountValue);
      }
      // Global cap: track cumulative usage per scholarship across all items
      if (schol.maxAmount) {
        const usedSoFar = scholarshipUsed.get(schol.id) ?? 0;
        const remaining = toCents(schol.maxAmount) - usedSoFar;
        scholThisItem = Math.min(scholThisItem, remaining);
        scholarshipUsed.set(schol.id, usedSoFar + scholThisItem);
      }
      scholarshipCents += scholThisItem;
    }
    scholarshipCents = Math.min(scholarshipCents, afterDiscountCents);

    const netCents = amountCents - discountCents - scholarshipCents;

    lines.push({
      description: item.description,
      originalAmount: fromCents(amountCents),
      discountAmount: fromCents(discountCents),
      scholarshipAmount: fromCents(scholarshipCents),
      netAmount: fromCents(netCents),
      isCompulsory: item.isCompulsory,
      billingCycle: item.billingCycle,
      feeItemId: item.feeItemId,
      feeCategoryId: item.feeCategoryId,
    });

    subtotalCents += amountCents;
    totalDiscountCents += discountCents;
    totalScholarshipCents += scholarshipCents;
  }

  return {
    lines,
    subtotal: fromCents(subtotalCents),
    totalDiscount: fromCents(totalDiscountCents),
    totalScholarship: fromCents(totalScholarshipCents),
    totalPayable: fromCents(subtotalCents - totalDiscountCents - totalScholarshipCents),
    siblingRank: input.siblingRank,
    currency: input.currency,
  };
}

/**
 * Generate an installment schedule for a given total amount.
 * Uses exact minor-unit allocation with deterministic remainder handling.
 */
export function generateInstallments(
  totalAmount: string,
  count: number,
  startDate: string,
  frequencyDays: number = 30,
): { installmentNumber: number; dueOn: string; amount: string }[] {
  const totalCents = toCents(totalAmount);
  const baseCents = Math.floor(totalCents / count);
  const remainder = totalCents - baseCents * count;
  const schedule: { installmentNumber: number; dueOn: string; amount: string }[] = [];

  const start = new Date(startDate);

  for (let i = 0; i < count; i++) {
    // Distribute remainder across the last installments
    const amountCents = i >= count - remainder ? baseCents + 1 : baseCents;
    const dueDate = new Date(start);
    dueDate.setDate(dueDate.getDate() + i * frequencyDays);

    schedule.push({
      installmentNumber: i + 1,
      dueOn: dueDate.toISOString().slice(0, 10),
      amount: fromCents(amountCents),
    });
  }

  return schedule;
}
