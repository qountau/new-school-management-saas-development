import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C2g" });
const bursar = await actor(S, PERMS.bursar);   // record_payment, NO approve_refund
const head = await actor(S, PERMS.head);
const inv = await invoice(S, student, year, 50000, { number: "C2G-1" });
// park 5,000 of surplus exactly as settle_verified_gateway_order does for over_payment
const u = (await q(`insert into public.unmatched_payments (school_id, domain, order_id, invoice_id, amount, currency, reason, order_status_at_receipt,
    evidence_status, provider_amount, provider_currency, evidence_confirmed_at, status)
  values ($1,'school_fee','pay-TEST-OVER',$2,5000,'TZS','over_payment','paid','provider_confirmed',5000,'TZS',now(),'pending_review') returning id`, [S, inv])
  .then(r=>r.rows[0].id, e=>{console.log("park failed:", e.message.replace(/\s+/g," ").slice(0,110)); return null;}));
if (u) {
  const c = await as(bursar);
  const out = await c.query("select public.resolve_unmatched_payment($1,$2,$3)", [u, "dismissed", "wrote it off at the desk"])
    .then(r=>`ACCEPTED ${JSON.stringify(r.rows[0]).slice(0,80)}`, e=>`${e.code}: ${e.message.replace(/\s+/g," ").slice(0,60)}`);
  await c.query("commit"); c.release();
  console.log("BURSAR dismisses a parked 5,000 (no approve_refund):", out);
  const st = (await q("select status from public.unmatched_payments where id=$1", [S && u])).rows[0];
  console.log("row status now:", JSON.stringify(st));
  const ch = await as(head);
  const refund = await ch.query("select public.resolve_unmatched_payment($1,$2,$3)", [u, "refund_required", "return it to the parent"])
    .then(()=>"accepted", e=>`${e.code}: ${e.message.replace(/\s+/g," ").slice(0,50)}`);
  await ch.query("rollback"); ch.release();
  console.log("HEADMASTER cannot even mark it for refund afterwards:", refund);
}
await cleanup(S, [bursar, head]); await done();
