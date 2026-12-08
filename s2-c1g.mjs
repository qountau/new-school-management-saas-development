import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1g" });
const bursar = await actor(S, PERMS.bursar);
const NOV = "2026-11-15";

// Case A: untouched invoice (no payments, no adjustments) -> button visible, void works?
const a = await invoice(S, student, year, 50000, { number: "C1g-A" });
const cb = await as(bursar);
console.log("A untouched   -> button:", Number((await cb.query("select paid_amount::text p from public.invoice_balances where invoice_id=$1",[a])).rows[0].p)===0,
  "| void:", await cb.query("select public.void_invoice($1,$2,$3)", [S, a, "raised in error, voiding now"]).then(()=>"ok",e=>e.code));

// Case B: invoice reduced to zero by a credit (no payment ever) -> is the button still shown?
const b = await invoice(S, student, year, 40000, { number: "C1g-B" });
await cb.query("select public.adjust_invoice($1,$2,'correction','decrease',40000,'credited in full, no payment ever')", [S, b]);
const bRow = (await cb.query("select paid_amount::text p, amount_due::text d, balance::text bal, payment_status s from public.invoice_balances where invoice_id=$1",[b])).rows[0];
console.log("B credited    ->", JSON.stringify(bRow), "| button:", Number(bRow.p)===0,
  "| void:", await cb.query("select public.void_invoice($1,$2,$3)", [S, b, "credited then voided now"]).then(()=>"ok",e=>e.code));

// Case C: a void attempt on an invoice with a PAID (confirmed) payment -> button hidden, and server refuses
const c3 = await invoice(S, student, year, 30000, { number: "C1g-C" });
await cb.query("select public.record_payment($1,$2,30000,'cash',$3,$4,'Office',$5,$6)", [S, student, "RC-G", NOV, "g-key-pad8", c3]);
const cRow = (await cb.query("select paid_amount::text p from public.invoice_balances where invoice_id=$1",[c3])).rows[0];
console.log("C fully paid  -> button:", Number(cRow.p)===0, "| void:", await cb.query("select public.void_invoice($1,$2,$3)", [S, c3, "paid invoice, void attempt"]).then(()=>"ok",e=>e.code));
await cb.query("rollback"); cb.release();
await cleanup(S, [bursar]); await done();
