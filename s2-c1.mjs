import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const log = [];
const t = (name, outcome) => { log.push([name, outcome]); console.log(`${name}: ${outcome}`); };

// ---------- V1a: two simultaneous record_payment for the same invoice ----------
{
  const inv = await invoice(S, student, year, 100000, { number: "C1-A" });
  const a = await as(bursar), b = await as(bursar);
  const pay = (c, key) => c.query("select public.record_payment($1,$2,40000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, `RC-${key}`, key, inv]).then(r => ({ ok: true, id: r.rows[0].p }), e => ({ ok: false, code: e.code, msg: e.message }));
  await pay(a, `c1-k1`);                      // A inserts, not committed
  const pb = pay(b, `c1-k2`);                 // B against the same invoice, different key
  const raced = await Promise.race([pb.then(r => r.ok ? "B inserted" : `B refused ${r.code}`), new Promise(r => setTimeout(() => r("B waiting on the invoice row"), 1200))]);
  await a.query("commit"); a.release();
  const rb = await pb; await b.query("commit").catch(() => {}); b.release();
  const bal = (await q("select paid_amount::text paid, balance::text bal from public.invoice_balances where invoice_id=$1", [inv])).rows[0];
  t("V1a two concurrent payments, same invoice", `${raced} | final paid=${bal.paid} balance=${bal.bal} (invoice 100000)`);
}

// ---------- V2: idempotency replay x10 ----------
{
  const inv = await invoice(S, student, year, 100000, { number: "C1-B" });
  const c = await as(bursar);
  const ids = new Set(); let refused = 0;
  for (let i = 0; i < 10; i++) {
    const r = await c.query("select public.record_payment($1,$2,10000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-REPLAY", "replay-key", inv]).then(x => x.rows[0].p, e => { refused++; return null; });
    if (r) ids.add(r);
  }
  await c.query("commit"); c.release();
  const rows = (await q("select count(*)::int n, sum(amount)::text s from public.payments where school_id=$1", [S])).rows[0];
  t("V2 webhook replay x10, same idempotency key", `${ids.size} distinct payment id(s), ${refused} refused, payments in table=${rows.n}, total=${rows.s}`);
}

// ---------- V3a: voided invoice accepts a payment? ----------
{
  const inv = await invoice(S, student, year, 50000, { number: "C1-C" });
  const c = await as(bursar);
  await c.query("select public.void_invoice($1,$2,$3)", [S, inv, "issued in error, voiding now"]);
  const r = await c.query("select public.record_payment($1,$2,10000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-VOID", "void-key", inv]).then(() => "ACCEPTED", e => `refused ${e.code}: ${e.message.slice(0,60)}`);
  await c.query("rollback"); c.release();
  t("V3a pay a VOIDED invoice", r);
}

// ---------- V3b: re-reverse a reversed payment ----------
{
  const inv = await invoice(S, student, year, 80000, { number: "C1-D" });
  const c = await as(bursar);
  const pay = (await c.query("select public.record_payment($1,$2,30000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-RV", "rv-key-pad8", inv])).rows[0].p;
  await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "first reversal of the payment", "MPESA-RV-1"]);
  const second = await c.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "second reversal attempt!!", "MPESA-RV-2"]).then(() => "ACCEPTED", e => `refused ${e.code}: ${e.message.slice(0,50)}`);
  await c.query("rollback"); c.release();
  t("V3b reverse a payment twice", second);
}

// ---------- V5: bursar calls reverse_payment directly (privilege escalation) ----------
{
  const inv = await invoice(S, student, year, 80000, { number: "C1-E" });
  const cb = await as(bursar);
  const pay = (await cb.query("select public.record_payment($1,$2,30000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-ESC", "esc-key-pad8", inv])).rows[0].p;
  const esc = await cb.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pay, "refund", "bursar reversing without approval", "MPESA-ESC-1"]).then(() => "ACCEPTED (escalation!)", e => `refused ${e.code}: ${e.message.slice(0,55)}`);
  await cb.query("rollback"); cb.release();
  t("V5 bursar calls reverse_payment directly", esc);
  // and the headmaster, for contrast
  const ch = await as(head, {});
  const esc2 = await ch.query("select public.has_permission($1,'finance.approve_refund') h", [S]).rows[0].h;
  await ch.query("rollback"); ch.release();
  t("   (headmaster holds finance.approve_refund)", String(esc2));
}

await cleanup(S, [bursar, head]);
await done();
