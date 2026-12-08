import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C2h" });
const bursar = await actor(S, PERMS.bursar);            // record_payment, no approve_refund
const head = await actor(S, PERMS.head);
const inv = await invoice(S, student, year, 50000, { number: "C2H-1" });
let n = 0;
const park = () => q(`insert into public.unmatched_payments (school_id, domain, order_id, invoice_id, amount, currency, reason,
    order_status_at_receipt, evidence_status, provider_amount, provider_currency, evidence_confirmed_at, status)
  values ($1,'school_fee',$3,$2,5000,'TZS','over_payment','paid','provider_confirmed',5000,'TZS',now(),'pending_review') returning id`, [S, inv, `pay-C2H-${++n}`]).then(r=>r.rows[0].id);

// 1. the exploit itself, after the fix
const u1 = await park();
// each attempt gets its own savepoint: a refusal aborts the transaction otherwise
const attempt = async (c, sql, args) => {
  await c.query("savepoint r");
  const out = await c.query(sql, args).then(r => `accepted ${JSON.stringify(r.rows[0])}`, e => `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,56)}`);
  await c.query("rollback to savepoint r");
  return out;
};
const c = await as(bursar);
console.log("BURSAR dismisses  :", await attempt(c, "select public.resolve_unmatched_payment($1,'dismissed','wrote it off at the desk')", [u1]));
// 2. the headmaster still can
const ch = await as(head);
console.log("HEADMASTER dismiss:", await attempt(ch, "select public.resolve_unmatched_payment($1,'dismissed','genuinely written off, approved')", [u1]));
// 3. marking for refund still needs the head, and a bursar still cannot
const u2 = await park();
console.log("BURSAR refund mark:", await attempt(c, "select public.resolve_unmatched_payment($1,'refund_required','send it back to the parent')", [u2]));
console.log("HEAD refund mark  :", await attempt(ch, "select public.resolve_unmatched_payment($1,'refund_required','send it back to the parent')", [u2]));
await c.query("commit"); await ch.query("commit"); c.release(); ch.release();
// 4. the three resolutions are still reachable, and 'applied' still validates evidence
const u3 = await park();
const c2 = await as(bursar);
console.log("BURSAR apply w/o payment id:", await attempt(c2, "select public.resolve_unmatched_payment($1,'applied','apply to the invoice')", [u3]));
await c2.query("commit"); c2.release();
await cleanup(S, [bursar, head]); await done();
