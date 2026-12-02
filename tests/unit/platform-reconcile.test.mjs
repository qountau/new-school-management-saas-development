// Pure reconciliation logic: provider verdicts, run budget / rate limiting, backoff, redaction.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  evaluateProviderStatus, createRunLimiter, nextCheckDelaySeconds, redactProviderResponse,reconciliationErrorCategory,
  MIN_BROWSER_POLL_GAP_SECONDS,
} from "../../src/lib/payments/platform-reconcile-core.ts";

const order = { amount: "71250.00", currency: "TZS" };
const resp = (o) => ({ success: true, data: [{ status: "SUCCESS", amount: "71250", currency: "TZS", transactionId: "T1", pgReferenceId: "R1", ...o }] });

describe("evaluateProviderStatus (nothing but the provider can cause settlement)", () => {
  test("exact amount + provider currency + identifier => paid", () => {
    const v = evaluateProviderStatus(order, resp({}));
    assert.equal(v.kind, "paid");
    assert.equal(v.currency, "TZS");
  });
  test("amount compared exactly in minor units, not as floats", () => {
    assert.equal(evaluateProviderStatus(order, resp({ amount: 71250.0 })).kind, "paid");
    assert.equal(evaluateProviderStatus(order, resp({ amount: "71249.99" })).reason, "amount-mismatch");
    assert.equal(evaluateProviderStatus(order, resp({ amount: "71250.001" })).reason, "amount-mismatch");
    assert.equal(evaluateProviderStatus(order, resp({ amount: undefined })).reason, "amount-mismatch");
  });
  test("currency must be reported by the provider and match; it is never assumed from the order", () => {
    assert.equal(evaluateProviderStatus(order, resp({ currency: undefined })).reason, "currency-missing");
    assert.equal(evaluateProviderStatus(order, resp({ currency: "USD" })).reason, "currency-mismatch");
    assert.equal(evaluateProviderStatus(order, resp({ currency: "tzs" })).kind, "paid");
  });
  test("a success without any provider transaction identifier is not settled", () => {
    assert.equal(evaluateProviderStatus(order, resp({ transactionId: undefined, pgReferenceId: undefined })).reason, "no-identifier");
  });
  test("pending / unknown / failed / empty responses", () => {
    assert.equal(evaluateProviderStatus(order, resp({ status: "PENDING" })).kind, "pending");
    assert.equal(evaluateProviderStatus(order, resp({ status: "weird" })).kind, "pending");
    assert.equal(evaluateProviderStatus(order, resp({ status: "FAILED", message: "insufficient funds" })).kind, "failed");
    assert.equal(evaluateProviderStatus(order, { success: true, data: [] }).kind, "pending");
  });
  test("redaction keeps only allow-listed provider fields", () => {
    const r = redactProviderResponse({ success: true, message: "secret", data: [{ status: "SUCCESS", amount: 1, extra: "msisdn" }] });
    assert.deepEqual(Object.keys(r).sort(), ["amount", "currency", "pgReferenceId", "status", "success", "transactionId"]);
  });
});

describe("run limiter bounds provider traffic", () => {
  const clock = () => {
    let t = 1_000;
    return { now: () => t, sleep: async (ms) => { t += ms; }, advance: (ms) => { t += ms; } };
  };
  test("never exceeds maxCalls", async () => {
    const l = createRunLimiter({ maxCalls: 3, minGapMs: 0, deadlineMs: 10_000 }, clock());
    const got = [await l.acquire(), await l.acquire(), await l.acquire(), await l.acquire()];
    assert.deepEqual(got, [true, true, true, false]);
  });
  test("spaces calls by minGapMs (rate limit)", async () => {
    const k = clock();
    const l = createRunLimiter({ maxCalls: 10, minGapMs: 250, deadlineMs: 10_000 }, k);
    const t0 = k.now();
    for (let i = 0; i < 4; i++) await l.acquire();
    assert.ok(k.now() - t0 >= 750);
  });
  test("stops at the wall-clock deadline", async () => {
    const k = clock();
    const l = createRunLimiter({ maxCalls: 100, minGapMs: 250, deadlineMs: 1_000 }, k);
    let granted = 0;
    while (await l.acquire()) granted++;
    assert.ok(granted <= 5, `granted ${granted}`);
  });
});

test("worker logging reduces failures to stable categories",()=>{assert.equal(reconciliationErrorCategory(Object.assign(new Error("provider response with token"),{name:"AzamPayError"})),"provider_error");assert.equal(reconciliationErrorCategory(Object.assign(new Error("private host"),{name:"AbortError"})),"timeout");assert.equal(reconciliationErrorCategory(new Error("raw database detail")),"unexpected");});

describe("retry policy", () => {
  test("backoff is monotonic and capped", () => {
    const seq = [0, 2, 3, 5, 6, 9, 10, 14, 15, 99].map((a) => nextCheckDelaySeconds(a, "pending"));
    assert.deepEqual(seq, [30, 30, 60, 60, 120, 120, 300, 300, 900, 900]);
    assert.equal(nextCheckDelaySeconds(1, "expired"), 1800);
  });
  test("browser polling cooldown is shorter than the polling interval", () => {
    assert.ok(MIN_BROWSER_POLL_GAP_SECONDS <= 10);
  });
});
