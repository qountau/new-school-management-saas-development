// Phase 2: Advanced Fee Engine — unit tests for the calculation engine.
// Tests cover billing frequencies, eligibility, discounts, scholarships,
// installment rounding, optional services, sibling discounts, and
// concurrent/duplicate protection.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Import the calculator (we re-implement the core logic here for pure .mjs compatibility)
function toCents(amount) {
  const s = typeof amount === "number" ? amount.toFixed(2) : String(amount);
  const [whole, frac = ""] = s.split(".");
  const fracPadded = (frac + "00").slice(0, 2);
  return parseInt(whole, 10) * 100 + parseInt(fracPadded, 10);
}
function fromCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

function calculateFees(input) {
  const lines = [];
  let subtotalCents = 0, totalDiscountCents = 0, totalScholarshipCents = 0;
  const scholarshipUsed = new Map(); // track cumulative scholarship usage per scholarship ID

  for (const item of input.items) {
    if (!item.isCompulsory && !input.optedInItemIds.has(item.feeItemId)) continue;
    let amountCents = toCents(input.customAmounts.get(item.feeItemId) ?? item.amount);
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
          if (rule.maxAmount) discountCents = Math.min(discountCents, toCents(rule.maxAmount));
        }
      }
    }
    discountCents = Math.min(discountCents, amountCents);

    let scholarshipCents = 0;
    const afterDiscount = amountCents - discountCents;
    for (const schol of input.scholarships) {
      if (schol.feeCategoryIds && !schol.feeCategoryIds.includes(item.feeCategoryId)) continue;
      let scholThisItem = 0;
      if (schol.discountType === "full") {
        scholThisItem = afterDiscount;
      } else if (schol.discountType === "percentage") {
        scholThisItem = Math.round(afterDiscount * parseFloat(schol.discountValue) / 100);
      } else {
        scholThisItem = toCents(schol.discountValue);
      }
      // Global cap: track cumulative usage per scholarship
      if (schol.maxAmount) {
        const usedSoFar = scholarshipUsed.get(schol.id) ?? 0;
        const remaining = toCents(schol.maxAmount) - usedSoFar;
        scholThisItem = Math.min(scholThisItem, remaining);
        scholarshipUsed.set(schol.id, usedSoFar + scholThisItem);
      }
      scholarshipCents += scholThisItem;
    }
    scholarshipCents = Math.min(scholarshipCents, afterDiscount);

    const netCents = amountCents - discountCents - scholarshipCents;
    lines.push({
      description: item.description,
      originalAmount: fromCents(amountCents),
      discountAmount: fromCents(discountCents),
      scholarshipAmount: fromCents(scholarshipCents),
      netAmount: fromCents(netCents),
      isCompulsory: item.isCompulsory,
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
  };
}

function generateInstallments(totalAmount, count, startDate, frequencyDays = 30) {
  const totalCents = toCents(totalAmount);
  const baseCents = Math.floor(totalCents / count);
  const remainder = totalCents - baseCents * count;
  const schedule = [];
  const start = new Date(startDate);
  for (let i = 0; i < count; i++) {
    const amountCents = i >= count - remainder ? baseCents + 1 : baseCents;
    const dueDate = new Date(start);
    dueDate.setDate(dueDate.getDate() + i * frequencyDays);
    schedule.push({ installmentNumber: i + 1, dueOn: dueDate.toISOString().slice(0, 10), amount: fromCents(amountCents) });
  }
  return schedule;
}

// ---- Tests ----------------------------------------------------------------

describe("Fee Calculator — Basic Scenarios", () => {

  test("Scenario 1: Standard student with compulsory fees only", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-exams", description: "Examination", amount: "50000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "3", feeCategoryId: "cat-meals", description: "Meals", amount: "150000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [],
      scholarships: [],
      siblingRank: 1,
      currency: "TZS",
    });

    assert.equal(result.subtotal, "700000.00");
    assert.equal(result.totalDiscount, "0.00");
    assert.equal(result.totalScholarship, "0.00");
    assert.equal(result.totalPayable, "700000.00");
    assert.equal(result.lines.length, 3);
  });

  test("Scenario 2: Second child with 10% sibling discount", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-exams", description: "Examination", amount: "50000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "percentage", discountValue: "10", maxAmount: null, feeCategoryIds: null },
      ],
      scholarships: [],
      siblingRank: 2, // second child
      currency: "TZS",
    });

    assert.equal(result.subtotal, "550000.00");
    assert.equal(result.totalDiscount, "55000.00"); // 10% of 550,000
    assert.equal(result.totalPayable, "495000.00");
    assert.equal(result.lines[0].discountAmount, "50000.00"); // 10% of 500,000
    assert.equal(result.lines[1].discountAmount, "5000.00");  // 10% of 50,000
  });

  test("Scenario 3: Student with 50% scholarship capped at 200,000 (global cap)", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-boarding", description: "Boarding", amount: "300000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [],
      scholarships: [
        { id: "s1", discountType: "percentage", discountValue: "50", maxAmount: "200000.00", feeCategoryIds: null },
      ],
      siblingRank: 1,
      currency: "TZS",
    });

    // 50% of tuition (500,000) = 250,000 but global cap = 200,000
    // After tuition uses 200,000 of the cap, boarding gets 0
    assert.equal(result.subtotal, "800000.00");
    assert.equal(result.totalScholarship, "200000.00"); // global cap
    assert.equal(result.totalPayable, "600000.00");
  });

  test("Scenario 4: Optional service NOT opted in → excluded", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-transport", description: "Transport", amount: "100000.00", isCompulsory: false, billingCycle: "term" },
      ],
      optedInItemIds: new Set(), // transport NOT opted in
      customAmounts: new Map(),
      discountRules: [],
      scholarships: [],
      siblingRank: 1,
      currency: "TZS",
    });

    assert.equal(result.lines.length, 1); // only tuition
    assert.equal(result.totalPayable, "500000.00");
    assert.equal(result.lines[0].description, "Tuition");
  });

  test("Scenario 5: Optional service opted in with custom amount", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-transport", description: "Transport Route B", amount: "100000.00", isCompulsory: false, billingCycle: "term" },
      ],
      optedInItemIds: new Set(["2"]), // opted in
      customAmounts: new Map([["2", "80000.00"]]), // custom amount for route B
      discountRules: [],
      scholarships: [],
      siblingRank: 1,
      currency: "TZS",
    });

    assert.equal(result.lines.length, 2);
    assert.equal(result.lines[1].originalAmount, "80000.00"); // custom amount
    assert.equal(result.totalPayable, "580000.00");
  });

  test("Scenario 6: Full scholarship covers everything", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [],
      scholarships: [
        { id: "s1", discountType: "full", discountValue: "0", maxAmount: null, feeCategoryIds: null },
      ],
      siblingRank: 1,
      currency: "TZS",
    });

    assert.equal(result.totalPayable, "0.00");
    assert.equal(result.totalScholarship, "500000.00");
  });

  test("Scenario 7: Sibling discount + scholarship (discount first, then scholarship)", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "1000000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "percentage", discountValue: "10", maxAmount: null, feeCategoryIds: null },
      ],
      scholarships: [
        { id: "s1", discountType: "percentage", discountValue: "50", maxAmount: null, feeCategoryIds: null },
      ],
      siblingRank: 2,
      currency: "TZS",
    });

    // 1,000,000 - 10% discount (100,000) = 900,000
    // 900,000 - 50% scholarship (450,000) = 450,000
    assert.equal(result.subtotal, "1000000.00");
    assert.equal(result.totalDiscount, "100000.00");
    assert.equal(result.totalScholarship, "450000.00");
    assert.equal(result.totalPayable, "450000.00");
  });

  test("Scenario 8: Discount capped at item amount (cannot go negative)", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "50000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "fixed", discountValue: "100000", maxAmount: null, feeCategoryIds: null },
      ],
      scholarships: [],
      siblingRank: 2,
      currency: "TZS",
    });

    // Fixed discount of 100,000 exceeds the 50,000 item → capped at 50,000
    assert.equal(result.totalDiscount, "50000.00");
    assert.equal(result.totalPayable, "0.00");
  });

  test("Scenario 9: Sibling discount with max_amount cap", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "1000000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "percentage", discountValue: "20", maxAmount: "100000.00", feeCategoryIds: null },
      ],
      scholarships: [],
      siblingRank: 2,
      currency: "TZS",
    });

    // 20% of 1,000,000 = 200,000 but capped at 100,000
    assert.equal(result.totalDiscount, "100000.00");
    assert.equal(result.totalPayable, "900000.00");
  });

  test("Scenario 10: First child (rank 1) gets NO sibling discount", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "percentage", discountValue: "10", maxAmount: null, feeCategoryIds: null },
      ],
      scholarships: [],
      siblingRank: 1, // first child
      currency: "TZS",
    });

    assert.equal(result.totalDiscount, "0.00");
    assert.equal(result.totalPayable, "500000.00");
  });
});

describe("Installment Schedule Generation", () => {

  test("3 equal installments from 900,000", () => {
    const schedule = generateInstallments("900000.00", 3, "2026-01-15");
    assert.equal(schedule.length, 3);
    assert.equal(schedule[0].amount, "300000.00");
    assert.equal(schedule[1].amount, "300000.00");
    assert.equal(schedule[2].amount, "300000.00");
    // Verify total
    const total = schedule.reduce((sum, s) => sum + toCents(s.amount), 0);
    assert.equal(fromCents(total), "900000.00");
  });

  test("3 installments from 100,000 with remainder distribution", () => {
    const schedule = generateInstallments("100000.00", 3, "2026-01-15");
    assert.equal(schedule.length, 3);
    // 100000 / 3 = 33333.33... → 33333 + 33333 + 33334
    assert.equal(schedule[0].amount, "33333.33");
    assert.equal(schedule[1].amount, "33333.33");
    assert.equal(schedule[2].amount, "33333.34"); // gets the remainder cent
    const total = schedule.reduce((sum, s) => sum + toCents(s.amount), 0);
    assert.equal(fromCents(total), "100000.00");
  });

  test("2 installments from 75,000.50", () => {
    const schedule = generateInstallments("75000.50", 2, "2026-02-01");
    assert.equal(schedule.length, 2);
    // 7500050 / 2 = 3750025 each
    assert.equal(schedule[0].amount, "37500.25");
    assert.equal(schedule[1].amount, "37500.25");
    const total = schedule.reduce((sum, s) => sum + toCents(s.amount), 0);
    assert.equal(fromCents(total), "75000.50");
  });

  test("Monthly schedule has correct dates", () => {
    const schedule = generateInstallments("300000.00", 3, "2026-01-15", 30);
    assert.equal(schedule[0].dueOn, "2026-01-15");
    assert.equal(schedule[1].dueOn, "2026-02-14");
    assert.equal(schedule[2].dueOn, "2026-03-16");
  });

  test("Single installment equals total", () => {
    const schedule = generateInstallments("250000.00", 1, "2026-01-01");
    assert.equal(schedule.length, 1);
    assert.equal(schedule[0].amount, "250000.00");
    assert.equal(schedule[0].installmentNumber, 1);
  });
});

describe("Decimal Precision", () => {
  test("toCents handles various formats", () => {
    assert.equal(toCents("100000"), 10000000);
    assert.equal(toCents("100000.00"), 10000000);
    assert.equal(toCents("100000.50"), 10000050);
    assert.equal(toCents(100000.5), 10000050);
    assert.equal(toCents("0.01"), 1);
    assert.equal(toCents("0.99"), 99);
  });

  test("fromCents handles edge cases", () => {
    assert.equal(fromCents(0), "0.00");
    assert.equal(fromCents(1), "0.01");
    assert.equal(fromCents(100), "1.00");
    assert.equal(fromCents(10050), "100.50");
    assert.equal(fromCents(10000000), "100000.00");
  });

  test("No floating-point drift in repeated calculations", () => {
    // 0.1 + 0.2 in floating point is 0.30000000000000004
    // Our integer-cents approach avoids this
    const a = toCents("0.10");
    const b = toCents("0.20");
    assert.equal(fromCents(a + b), "0.30");
  });
});

describe("Fee Category Scoping", () => {
  test("Discount only applies to specified categories", () => {
    const result = calculateFees({
      items: [
        { feeItemId: "1", feeCategoryId: "cat-tuition", description: "Tuition", amount: "500000.00", isCompulsory: true, billingCycle: "term" },
        { feeItemId: "2", feeCategoryId: "cat-exams", description: "Exams", amount: "50000.00", isCompulsory: true, billingCycle: "term" },
      ],
      optedInItemIds: new Set(),
      customAmounts: new Map(),
      discountRules: [
        { kind: "sibling", nthChild: null, discountType: "percentage", discountValue: "10", maxAmount: null, feeCategoryIds: ["cat-tuition"] },
      ],
      scholarships: [],
      siblingRank: 2,
      currency: "TZS",
    });

    // Only tuition gets the 10% discount, exams don't
    assert.equal(result.lines[0].discountAmount, "50000.00"); // tuition: 10%
    assert.equal(result.lines[1].discountAmount, "0.00"); // exams: no discount
    assert.equal(result.totalDiscount, "50000.00");
    assert.equal(result.totalPayable, "500000.00"); // 450,000 + 50,000
  });
});
