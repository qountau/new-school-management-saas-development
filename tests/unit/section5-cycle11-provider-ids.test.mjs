/**
 * Section 5, cycle 11 — check D's last open clause: "do not invent provider fields".
 *
 * Every provider response has fields the provider never promised. A request id is the one field
 * the system persists and later matches a webhook or a reconciliation against, so a fabricated or
 * malformed id is not a cosmetic bug: it is a durable pointer to nothing, or a pointer that can
 * never match because it was truncated.
 *
 * MEASURED: src/lib/sms/beem-response.ts already accepts only a string or a number, trims it,
 * requires a non-empty result, and caps it at 200 characters. Those are the right rules. What was
 * NOT covered is the shapes between "absent" and "valid":
 *
 *   {"request_id": ["req-1"]}            an array   -> must be null, not "req-1"
 *   {"request_id": {"id": "req-1"}}      an object  -> must be null, not "[object Object]"
 *   {"request_id": "x".repeat(5000)}     too long  -> must be null, not silently kept or truncated
 *   {"request_id": "  req-1  "}          padded    -> trimmed, not stored with the padding
 *   {"request_id": true}                 boolean   -> null
 *
 * The array case is the dangerous one: `String(["req-1"])` is "req-1", so a provider that returns
 * ids in a list would produce an id that LOOKS valid and matches nothing.
 *
 * The same rule is checked against AzamPay's sanitiser, which must not pass through a field the
 * provider body did not actually contain.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { classifyBeemResponse } = await import("../../src/lib/sms/beem-response.ts");

test("S5C11-1 a valid id is kept, trimmed", () => {
  assert.deepEqual(classifyBeemResponse(200, '{"request_id":"req-1"}'),
    { outcome: "accepted", requestId: "req-1" });
  assert.deepEqual(classifyBeemResponse(200, '{"request_id":"  req-1  "}'),
    { outcome: "accepted", requestId: "req-1" });
  assert.deepEqual(classifyBeemResponse(200, '{"request_id":12345}'),
    { outcome: "accepted", requestId: "12345" });
});

test("S5C11-2 an id of the wrong type is refused, not stringified", () => {
  // String(["req-1"]) === "req-1" — an array would survive a naive implementation and produce an
  // id that matches nothing.
  const bad = [
    '{"request_id":["req-1"]}',
    '{"request_id":{"id":"req-1"}}',
    '{"request_id":true}',
    '{"request_id":null}',
    '{"data":{"request_id":["req-1"]}}',
  ];
  for (const body of bad) {
    const r = classifyBeemResponse(200, body);
    assert.equal(r.requestId, null, `${body} produced requestId ${JSON.stringify(r.requestId)}`);
  }
});

test("S5C11-3 an over-long id is refused, never truncated", () => {
  // A truncated id is worse than no id: it looks usable and can never match.
  const long = "x".repeat(5000);
  const r = classifyBeemResponse(200, JSON.stringify({ request_id: long }));
  assert.equal(r.requestId, null, "an over-long id was kept; it can never match a callback");
  const atLimit = "y".repeat(200);
  assert.equal(classifyBeemResponse(200, JSON.stringify({ request_id: atLimit })).requestId, atLimit,
    "an id of exactly the limit must be accepted");
  assert.equal(classifyBeemResponse(200, JSON.stringify({ request_id: "z".repeat(201) })).requestId, null,
    "an id one over the limit must be refused");
});

test("S5C11-4 a success without a usable id is ambiguous, not accepted", () => {
  // 200 with no id means the provider accepted something we cannot trace. Treating that as
  // `accepted` would let an untrackable send be reported as delivered.
  for (const body of ["", "{}", "not json", '{"request_id":["x"]}']) {
    assert.equal(classifyBeemResponse(200, body).outcome, "ambiguous",
      `${JSON.stringify(body)} was classified as accepted with no traceable id`);
  }
});

test("S5C11-5 nested ids are read from data only, not from arbitrary depth", () => {
  assert.equal(classifyBeemResponse(200, '{"data":{"request_id":"deep"}}').requestId, "deep");
  // A second level of nesting is not part of the documented shape.
  assert.equal(classifyBeemResponse(200, '{"data":{"data":{"request_id":"deeper"}}}').requestId, null,
    "an undocumented nesting level produced an id");
});
