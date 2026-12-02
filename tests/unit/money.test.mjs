import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FeeInputError, toCents, fromCents, toSafeWholeAmount } from "../../src/lib/fees/money.ts";

describe("exact money conversion", () => {
  test("minor-unit parsing and formatting never use floating point", () => {
    assert.equal(toCents("0.10"), 10n);
    assert.equal(toCents("999999999999.99"), 99999999999999n);
    assert.equal(fromCents(10n), "0.10");
  });

  test("AzamPay whole-unit conversion accepts only exact safe positive integers", () => {
    assert.equal(toSafeWholeAmount("25000.00"), 25000);
    assert.throws(() => toSafeWholeAmount("25000.01"), FeeInputError);
    assert.throws(() => toSafeWholeAmount("0.00"), FeeInputError);
    assert.throws(() => toSafeWholeAmount("-1.00"), FeeInputError);
    assert.throws(() => toSafeWholeAmount("9007199254740992.00"), FeeInputError);
  });
});
