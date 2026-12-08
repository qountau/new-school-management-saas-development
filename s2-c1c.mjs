import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1c" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const t = (n, o) => console.log(`${n}: ${o}`);
const NOV = "2026-11-15";

// V3b reverse twice
{
  const inv = await invoice(S, student, year, 80000, { number: "C1c-D" });
  const c = await as(bursar);
  const pay = (await c.query("select public.record_payment($1,$2,30000,'cash',$3,$4,'Office',$5,$6) p", [S, student, "RC-RV", NOV, "rv-key-pad8", inv])).rows[0].p;
  await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "first reversal of the payment", "MPESA-RV-1"]);
  const second = await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "second reversal attempt!!", "MPESA-RV-2"]).then(() => "ACCEPTED", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,55)}`);
  await c.query("rollback"); c.release();
  t("V3b reverse a payment twice", second);
}

// V5 privilege escalation: bursar reverses directly
{
  const inv = await invoice(S, student, year, 80000, { number: "C1c-E" });
  const cb = await as(bursar);
  const pay = (await cb.query("select public.record_payment($1,$2,30000,'cash',$3,$4,'Office',$5,$6) p", [S, student, "RC-ESC", NOV, "esc-key-pad8", inv])).rows[0].p;
  // the payment id lives inside THIS uncommitted transaction
  const payInside = (await cb.query("select id from public.payments where school_id=$1", [S])).rows[0].id;
  const esc = await cb.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, payInside, "refund", "bursar reversing without approval", "MPESA-ESC-1"]).then(() => "ACCEPTED (escalation!)", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,70)}`);
  await cb.query("rollback"); cb.release();
  t("V5 bursar calls reverse_payment directly", esc);
}

// V2b replay the SAME reverse_payment three times (idempotent reversal?)
{
  const inv = await invoice(S, student, year, 80000, { number: "C1c-F" });
  const c = await as(bursar);
  const pay = (await c.query("select public.record_payment($1,$2,30000,'cash',$3,$4,'Office',$5,$6) p", [S, student, "RC-RP", NOV, "rp-key-pad8", inv])).rows[0].p;
  const outs = [];
  for (let i = 0; i < 3; i++) outs.push(await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "repeated reversal for replay", `MPESA-RP-${i}`]).then(() => "ok", e => e.code));
  const revs = (await c.query("select count(*)::int n from public.payment_reversals where school_id=$1 and payment_id=$2", [S, pay])).rows[0].n;
  await c.query("rollback"); c.release();
  t("V2b replay reverse_payment x3", `outcomes=${outs.join(",")} reversal rows=${revs}`);
}
await cleanup(S, [bursar, head]); await done();
