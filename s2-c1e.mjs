import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1e" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const NOV = "2026-11-15";
const payIt = (c, amt, ref, key, inv) => c.query("select public.record_payment($1,$2,$3,'cash',$4,$5,'Office',$6,$7) p", [S, student, amt, ref, NOV, key, inv]).then(r => r.rows[0].p);
const pid = (c) => c.query("select id from public.payments where school_id=$1 order by created_at desc limit 1", [S]).then(r => r.rows[0].id);

// A: does the headmaster's reversal land on a COMMITTED payment?
const invA = await invoice(S, student, year, 80000, { number: "C1e-A" });
const cb = await as(bursar);
await payIt(cb, 30000, "RC-A", "a-key-pad8", invA);
const pA = await pid(cb);
await cb.query("commit"); cb.release();
const ch = await as(head);
const revA = await ch.query("select public.reverse_payment($1,$2,$3,$4,$5) r", [S, pA, "refund", "headmaster approves the refund", "MPESA-A-1"]).then(r => ({ ok: true, r: r.rows[0].r }), e => ({ ok: false, code: e.code, msg: e.message.replace(/\s+/g," ") }));
await ch.query("commit"); ch.release();
console.log("A reversal by headmaster on a committed payment:", revA.ok ? JSON.stringify(revA.r) : `${revA.code}: ${revA.msg}`);

// B: what does the balance say now
const balA = (await q("select paid_amount::text p, balance::text b, payment_status s from public.invoice_balances where invoice_id=$1", [invA])).rows[0];
console.log("A invoice after the reversal:", JSON.stringify(balA));

// C: the original complaint — pay, commit, reverse, then try to VOID
const invC = await invoice(S, student, year, 60000, { number: "C1e-C" });
const c2 = await as(bursar);
await payIt(c2, 60000, "RC-C", "c-key-pad8", invC);
await c2.query("commit"); c2.release();
const ch2 = await as(head);
await ch2.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, await pid(c2), "refund", "full refund of the payment", "MPESA-C-1"]);
await ch2.query("commit"); ch2.release();
const balC = (await q("select paid_amount::text p, balance::text b from public.invoice_balances where invoice_id=$1", [invC])).rows[0];
const cb2 = await as(bursar);
const voidC = await cb2.query("select public.void_invoice($1,$2,$3)", [S, invC, "invoice raised in error, void it"]).then(() => "VOIDED", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,60)}`);
await cb2.query("commit"); cb2.release();
console.log("C invoice after full refund:", JSON.stringify(balC), "| void:", voidC);

// D: void refusal leaves the invoice as the ONLY record of a mistake
const stillThere = (await q("select status from public.invoices where id=$1", [invC])).rows[0].status;
console.log("C invoice status after the refusal:", stillThere);

await cleanup(S, [bursar, head]); await done();
