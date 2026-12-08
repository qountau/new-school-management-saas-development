/**
 * Section 5, cycle 2 — check D for SMS: does the system ever claim a message was delivered when
 * it only knows the provider accepted it, and can a failed report silently lose a send?
 *
 * Two claims are measured here against the real modules:
 *
 *  1. `classifyBeemResponse` — a 5xx or 408 is AMBIGUOUS, not rejected (the provider may have
 *     sent it), a 4xx is REJECTED (it did not), and a 2xx WITHOUT a request id is ambiguous
 *     rather than accepted. Getting this wrong is how a queued SMS is either sent twice or
 *     silently dropped.
 *  2. `executeSmsProviderAttempt` — when the provider accepted a message but the outcome could
 *     not be persisted, the error carries the provider outcome forward (`SmsOutcomePersistenceError`)
 *     instead of collapsing to a generic failure. The dispatcher logs it as `database-report-failed`
 *     with the provider outcome, which is the difference between "we do not know" and "it failed".
 *
 * The honest limit, recorded rather than papered over: provider ACCEPTANCE is not handset
 * DELIVERY. Nothing in this system can observe that a message reached a phone, and the summary
 * field is named `accepted` for that reason. Real Beem behaviour is NOT VERIFIED — no provider
 * call was made.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { classifyBeemResponse } = await import("../../src/lib/sms/beem-response.ts");
const { executeSmsProviderAttempt, SmsOutcomePersistenceError } = await import(
  "../../src/lib/sms/provider-attempt.ts"
);

test("S5C2-18 a 5xx or 408 is ambiguous, never rejected", () => {
  for (const status of [500, 502, 503, 504, 408]) {
    const r = classifyBeemResponse(status, "");
    assert.equal(r.outcome, "ambiguous",
      `HTTP ${status} was classified ${r.outcome}; the provider may already have sent the message`);
  }
});

test("S5C2-19 a 4xx is rejected, because the provider refused it", () => {
  for (const status of [400, 401, 403, 422, 429]) {
    assert.equal(classifyBeemResponse(status, "").outcome, "rejected", `HTTP ${status}`);
  }
});

test("S5C2-20 a 2xx without a request id is ambiguous, not accepted", () => {
  // "Accepted" requires evidence: a provider id to reconcile against. A 200 with an empty or
  // unparseable body is exactly the case where claiming success would be a lie.
  for (const body of ["", "{}", "not json", '{"data":{}}', '{"request_id":""}']) {
    assert.equal(classifyBeemResponse(200, body).outcome, "ambiguous",
      `a 200 with body ${JSON.stringify(body)} was treated as accepted`);
  }
});

test("S5C2-21 an accepted response yields the provider id, from either envelope shape", () => {
  for (const body of [
    '{"request_id":"abc123"}',
    '{"requestId":"abc123"}',
    '{"message_id":"abc123"}',
    '{"data":{"request_id":"abc123"}}',
    '{"data":{"message_id":"abc123"}}',
  ]) {
    const r = classifyBeemResponse(200, body);
    assert.equal(r.outcome, "accepted", body);
    assert.equal(r.requestId, "abc123", body);
  }
});

test("S5C2-22 a provider id is bounded, so it cannot become a payload sink", () => {
  const huge = "x".repeat(500);
  const r = classifyBeemResponse(200, JSON.stringify({ request_id: huge }));
  assert.equal(r.outcome, "ambiguous", "an oversized id was accepted");
  assert.equal(r.requestId, null);
});

test("S5C2-23 a failed outcome report keeps the provider outcome instead of losing it", async () => {
  // The provider accepted the SMS; the database write then failed. A generic error here would
  // lose the fact that a message was actually sent, and the message would be retried.
  const attempt = executeSmsProviderAttempt({
    send: async () => ({ requestId: "provider-1" }),
    classify: () => "ambiguous",
    persist: async () => {
      throw new Error("db down");
    },
  });
  const err = await attempt.then(() => null).catch((e) => e);
  assert.ok(err instanceof SmsOutcomePersistenceError, `got ${err?.name ?? "no error"}`);
  assert.equal(err.providerOutcome.state, "accepted");
  assert.equal(err.providerOutcome.providerId, "provider-1");
  assert.ok(!JSON.stringify(err.message).includes("provider-1"), "the error message leaks the id");
});

test("S5C2-24 a rejected send is reported, not retried as a success", async () => {
  const persisted = [];
  const outcome = await executeSmsProviderAttempt({
    send: async () => {
      throw new Error("refused");
    },
    classify: () => "rejected",
    persist: async (o) => persisted.push(o),
  });
  assert.equal(outcome.state, "rejected");
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].state, "rejected");
});
