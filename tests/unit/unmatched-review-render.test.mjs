import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dal = readFileSync("src/dal/unmatched-payments.ts", "utf8");
const detail = readFileSync("src/app/(app)/finance/unmatched-payments/[id]/page.tsx", "utf8");
const payments = readFileSync("src/app/(app)/finance/payments/page.tsx", "utf8");

// S2-066: the page called item.expected_currency.trim(). The column is nullable and the DAL
// typed it as a plain string, so any queue row without expected_* threw and the whole detail
// page was replaced by the error boundary -- readers holding every permission saw nothing.
test("queue reads coalesce the nullable expected amount and currency", () => {
  assert.doesNotMatch(dal, /u\.expected_amount::text,u\.expected_currency/);
  assert.equal(dal.match(/coalesce\(u\.expected_amount,u\.amount\)/g).length, 2);
  assert.equal(dal.match(/coalesce\(u\.expected_currency,u\.currency\)/g).length, 2);
});

// S2-067: the queue is the headmaster's too (they decide refunds) but the only link to it was
// rendered for finance.record_payment, which they do not hold. Reading follows the page gate.
test("the unmatched review link follows the page's own read gate", () => {
  assert.match(payments, /\(can\(ctx,"finance\.view"\)\|\|can\(ctx,"finance\.record_payment"\)\)&&<Link href="\/finance\/unmatched-payments"/);
  assert.match(payments, /can\(ctx,"finance\.record_payment"\)&&<><Link href="\/finance\/payments\/new"/);
});

// S2-067 gated this on the permission alone. S2-072 added the fact: a refund of a charge the
// provider never confirmed would record money leaving the books on a guess, so the control now
// also requires confirmed evidence -- independently of what the database refuses.
test("the refund completion control stays limited to finance.approve_refund", () => {
  assert.match(detail, /item\.status==="refund_required"&&!item\.refund_reference&&confirmed&&can\(ctx,"finance\.approve_refund"\)/);
  assert.match(detail, /const confirmed=item\.evidence_status==="provider_confirmed"&&item\.provider_amount&&item\.provider_currency/);
});
