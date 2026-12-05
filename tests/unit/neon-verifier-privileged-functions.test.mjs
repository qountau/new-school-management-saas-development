// S2-052: the Neon verifier could report a false all-clear.
//
// These tests pin the two halves of the bug so neither can come back:
//   1. the permitted function must be recognised regardless of search_path;
//   2. a genuinely escalated worker entry point must produce a FINDING, not a printed field.
//
// The real-world trigger is recorded in the ledger: an artifact attached as evidence
// contained "privilegedFunctionsWithAppExecute": ["public.settle_verified_gateway_order(text)"]
// because `oid::regprocedure::text` is schema-qualified when `public` is not on the
// session search_path, so a substring match missed the allow-list entry.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessAppExecutablePrivilegedFunctions,
  APP_EXECUTABLE_ALLOWED,
} from "../../scripts/lib/privileged-function-acl.mts";

const row = (proname, app_exec, signature = proname) => ({ proname, signature, app_exec });

test("the shape that produced the bad artifact is recognised, not flagged", () => {
  // Exactly the row from the pasted artifact: schema-qualified because search_path omitted
  // public. Match must be on proname, so this is correctly treated as the permitted one.
  const assessment = assessAppExecutablePrivilegedFunctions([
    row("settle_verified_gateway_order", true, "public.settle_verified_gateway_order(text)"),
  ]);
  assert.deepEqual(assessment.unexpected, []);
  assert.deepEqual(assessment.findings, []);
  assert.deepEqual(assessment.appExecutable, ["settle_verified_gateway_order"]);
});

test("an unqualified signature is treated identically", () => {
  const a = assessAppExecutablePrivilegedFunctions([
    row("settle_verified_gateway_order", true, "settle_verified_gateway_order(text)"),
  ]);
  assert.deepEqual(a.findings, [], "search_path must not change the verdict");
});

test("a genuinely escalated worker entry point is a FINDING, not a printed list", () => {
  // The dangerous half: before the fix this produced status "verified" with findings [].
  const assessment = assessAppExecutablePrivilegedFunctions([
    row("settle_verified_gateway_order", true, "public.settle_verified_gateway_order(text)"),
    row("run_reminder_generation", true, "public.run_reminder_generation()"),
  ]);
  assert.deepEqual(assessment.unexpected, ["run_reminder_generation"]);
  assert.equal(assessment.findings.length, 1);
  assert.equal(assessment.findings[0].code, "privileged_function_app_executable");
  assert.equal(assessment.findings[0].detail, "run_reminder_generation");
});

test("every worker entry point is caught if it becomes app-executable", () => {
  const workers = [
    "claim_sms_outbox",
    "run_reminder_generation",
    "cleanup_settlement_tokens",
    "claim_platform_orders_for_reconciliation",
    "run_auto_invoicing_tracked",
    "recover_stale_sms",
    "mark_lapsed_subscriptions_past_due",
  ];
  const assessment = assessAppExecutablePrivilegedFunctions(workers.map((n) => row(n, true)));
  assert.deepEqual(assessment.unexpected, [...workers].sort(), "none may pass silently");
  assert.equal(assessment.findings.length, workers.length);
});

test("a function that is not app-executable is neither allowed nor flagged", () => {
  const assessment = assessAppExecutablePrivilegedFunctions([
    row("run_reminder_generation", false, "public.run_reminder_generation()"),
  ]);
  assert.deepEqual(assessment.appExecutable, []);
  assert.deepEqual(assessment.findings, []);
});

test("the allow-list contains exactly one function", () => {
  // If this grows, the new entry needs the same reasoning recorded as the settlement path:
  // it must be a function whose entire input is a token/identifier the caller cannot use to
  // choose an amount.
  assert.deepEqual([...APP_EXECUTABLE_ALLOWED], ["settle_verified_gateway_order"]);
});

test("no rows at all is clean (defensive: an empty result must not read as success)", () => {
  const assessment = assessAppExecutablePrivilegedFunctions([]);
  assert.deepEqual(assessment.findings, []);
  assert.deepEqual(assessment.appExecutable, []);
});
