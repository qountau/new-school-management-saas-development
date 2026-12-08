import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1b" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const t = (n, o) => console.log(`${n}: ${o}`);

// V3a again, but report the FULL error text (tail matters)
{
  const inv = await invoice(S, student, year, 50000, { number: "C1b-C" });
  const c = await as(bursar);
  await c.query("select public.void_invoice($1,$2,$3)", [S, inv, "issued in error, voiding now"]);
  const r = await c.query("select public.record_payment($1,$2,10000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-VOID", "void-key", inv]).then(() => "ACCEPTED", e => `refused ${e.code} | ${e.message.replace(/\s+/g," ").slice(0,160)}`);
  await c.query("rollback"); c.release();
  t("V3a pay a VOIDED invoice", r);
}

// V3c: can a voided invoice be paid with the invoice arg OMITTED (no allocation target)?
{
  const inv = await invoice(S, student, year, 50000, { number: "C1b-C2" });
  const c = await as(bursar);
  await c.query("select public.void_invoice($1,$2,$3)", [S, inv, "issued in error, voiding now"]);
  const r = await c.query("select public.record_payment($1,$2,10000,'cash',$3,'2026-11-15','Office',$4)", [S, student, "RC-VOID2", "void-key2"]).then(() => "ACCEPTED into the voided invoice", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,70)}`);
  const alloc = (await q("select count(*)::int n from public.payment_allocations where school_id=$1 and invoice_id=$2", [S, inv])).rows[0].n;
  await c.query("rollback"); c.release();
  t("V3c pay with no invoice arg while a voided one exists", `${r} | allocations to the voided invoice: ${alloc}`);
}

// V3b: reverse twice
{
  const inv = await invoice(S, student, year, 80000, { number: "C1b-D" });
  const c = await as(bursar);
  const pay = (await c.query("select public.record_payment($1,$2,30000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-RV", "rv-key-pad8", inv])).rows[0].p;
  await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "first reversal of the payment", "MPESA-RV-1"]);
  const second = await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "second reversal attempt!!", "MPESA-RV-2"]).then(() => "ACCEPTED", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,50)}`);
  await c.query("rollback"); c.release();
  t("V3b reverse a payment twice", second);
}

// V5: bursar calls reverse_payment directly
{
  const inv = await invoice(S, student, year, 80000, { number: "C1b-E" });
  const cb = await as(bursar);
  const pay = (await cb.query("select public.record_payment($1,$2,30000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-ESC", "esc-key-pad8", inv])).rows[0].p;
  const esc = await cb.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "bursar reversing without approval", "MPESA-ESC-1"]).then(() => "ACCEPTED (escalation!)", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,60)}`);
  const stillConfirmed = (await q("select status from public.payments where school_id=$1 and id=$2", [S, pay])).rows[0]?.status;
  await cb.query("rollback"); cb.release();
  t("V5 bursar calls reverse_payment directly", `${esc} | payment status: ${stillConfirmed}`);
  const chh = (await q("select public.has_permission($1,'finance.approve_refund') h from (select 1) x", [S]).rows[0]);
  t("   headmaster holds finance.approve_refund", String(chh.h));
}
await cleanup(S, [bursar, head]);
await done();
