import { school, actor, as, cleanup, done, q } from "./s2x.mjs";
const { S } = await school({ name: "C1k" });
// one human who can both record and approve
const both = await actor(S, ["finance.view","finance.manage_expenses","finance.approve_expense","finance.record_payment"]);
const c = await as(both);
const cat = (await q("insert into public.expense_categories (school_id,name) values ($1,'Audit') returning id",[S])).rows[0].id;
const exp = (await c.query("insert into public.expenses (school_id,category_id,description,amount,incurred_on,status,recorded_by) values ($1,$2,'my own spend',9000,'2026-11-20','pending',$3) returning id",[S,cat,both])).rows[0].id;
const out = await c.query("select public.decide_expense($1,'approved','I approve my own')",[exp]).then(()=>"ACCEPTED (no separation of duties)", e=>`${e.code}: ${e.message.replace(/\s+/g," ").slice(0,60)}`);
console.log("SAME human records AND approves an expense:", out);
await c.query("commit"); c.release();
await cleanup(S,[both]); await done();
