import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1j" });
const bursar = await actor(S, [...PERMS.bursar, "finance.approve_refund"]);
const head = await actor(S, PERMS.head);
const NOV = "2026-11-15";
const inv = await invoice(S, student, year, 50000, { number: "C1j-1" });
const cb = await as(bursar);
await cb.query("select public.record_payment($1,$2,50000,'cash',$3,$4,'Office',$5,$6)", [S, student, "RC-J", NOV, "j-key-pad8", inv]);
await cb.query("commit"); cb.release();
// the payment detail page lets the head reverse their own payment. Does the DB stop it?
const own = (await q("select id from public.payments where school_id=$1", [S])).rows[0].id;
const ch = await as(bursar);   // same human who recorded it
const self = await ch.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, own, "reversal", "I recorded this wrongly myself", null])
  .then(() => "ACCEPTED — the recorder reversed their own payment", e => `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,70)}`);
await ch.query("commit"); ch.release();
console.log("separation of duties on payments:", self);

// for contrast: does the same human's own EXPENSE get blocked?
const c = await as(bursar);
const cat = (await q("insert into public.expense_categories (school_id,name) values ($1,'Audit') returning id",[S])).rows[0].id;
const exp = (await c.query("insert into public.expenses (school_id,category_id,description,amount,incurred_on,status,recorded_by) values ($1,$2,'own expense',9000,'2026-11-20','pending',$3) returning id",[S,cat,bursar])).rows[0].id;
await c.query("commit"); c.release();
const app = await actor(S, ["finance.view","finance.approve_expense"]);
const ca = await as(app);
console.log("same human approves own expense:", await ca.query("select public.decide_expense($1,'approved','mine')",[exp]).then(()=>"ACCEPTED", e=>`${e.code} — blocked`));
await ca.query("rollback"); ca.release();
await cleanup(S, [bursar, head, app]); await done();
