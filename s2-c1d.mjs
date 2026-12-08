import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1d" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const t = (n, o) => console.log(`${n}: ${o}`);
const NOV = "2026-11-15";
const payIt = (c, amt, ref, key, inv) => c.query("select public.record_payment($1,$2,$3,'cash',$4,$5,'Office',$6,$7) p", [S, student, amt, ref, NOV, key, inv]).then(r => r.rows[0].p);

// V5 privilege escalation, done properly: bursar CANNOT reverse; head can.
{
  const inv = await invoice(S, student, year, 80000, { number: "C1d-E" });
  const cb = await as(bursar);
  await payIt(cb, 30000, "RC-ESC", "esc-key-pad8", inv);
  const pid = (await cb.query("select id from public.payments where school_id=$1", [S])).rows[0].id;
  const esc = await cb.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "bursar reversing without approval", "MPESA-ESC-1"])
    .then(() => "ACCEPTED (ESCALATION)", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,60)}`);
  await cb.query("commit"); cb.release();
  t("V5 bursar calls reverse_payment directly", esc);
  const ch = await as(head);
  const okHead = await ch.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "headmaster approves the refund", "MPESA-ESC-2"])
    .then(() => "accepted", e => `refused ${e.code}`);
  await ch.query("commit"); ch.release();
  t("   same reversal by the headmaster", okHead);
}

// V3b reverse twice — now as the headmaster
{
  const inv = await invoice(S, student, year, 80000, { number: "C1d-D" });
  const cb = await as(bursar);
  await payIt(cb, 25000, "RC-RV", "rv-key-pad8", inv);
  const pid = (await cb.query("select id from public.payments where school_id=$1 order by created_at desc limit 1", [S])).rows[0].id;
  await cb.query("commit"); cb.release();
  const ch = await as(head);
  await ch.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "first reversal of the payment", "MPESA-RV-1"]);
  const second = await ch.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "second reversal attempt!!", "MPESA-RV-2"])
    .then(() => "ACCEPTED (double refund!)", e => `refused ${e.code}: ${e.message.replace(/\s+/g," ").slice(0,50)}`);
  await ch.query("commit"); ch.release();
  const revs = (await q("select count(*)::int n from public.payment_reversals where school_id=$1 and payment_id=$2", [S, pid])).rows[0].n;
  const bal = (await q("select paid_amount::text p, balance::text b from public.invoice_balances where invoice_id=$1", [inv])).rows[0];
  t("V3b reverse a payment twice", `${second} | reversal rows=${revs} | invoice paid=${bal.p} balance=${bal.b}`);
}

// V2b: two SIMULTANEOUS reversals of the same payment
{
  const inv = await invoice(S, student, year, 80000, { number: "C1d-G" });
  const cb = await as(bursar);
  await payIt(cb, 20000, "RC-PAR", "par-key-pad8", inv);
  const pid = (await cb.query("select id from public.payments where school_id=$1 order by created_at desc limit 1", [S])).rows[0].id;
  await cb.query("commit"); cb.release();
  const a = await as(head), b = await as(head);
  const go = (c, ref) => c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "concurrent reversal attempt", ref]).then(() => "ok", e => e.code);
  await go(a, "MPESA-PAR-1");
  const second = await Promise.race([go(b, "MPESA-PAR-2"), new Promise(r => setTimeout(() => r("waiting on the payment row"), 1200))]);
  await a.query("commit"); a.release();
  const bOut = await second; await b.query("commit").catch(() => {}); b.release();
  const revs = (await q("select count(*)::int n from public.payment_reversals where school_id=$1 and payment_id=$2", [S, pid])).rows[0].n;
  t("V2c two CONCURRENT reversals of one payment", `${second} | ${bOut} | reversal rows=${revs} (must be 1)`);
}
await cleanup(S, [bursar, head]); await done();
