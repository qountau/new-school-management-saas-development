import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1i" });
// an accountant who records spend, and a separate approver
const rec = await actor(S, [...PERMS.bursar]);
const app = await actor(S, ["finance.view", "finance.approve_expense"]);
const t = (n, o) => console.log(`${n}: ${o}`);
// an expense row recorded by 'rec' (insert directly, as the app role, pending)
const c = await as(rec);
await c.query("select set_config('request.jwt.claim.sub',$1,true)", [rec]);
// category_id is NOT NULL and a fresh school has none, so make one first
const catId = (await q("insert into public.expense_categories (school_id,name) values ($1,'Audit') returning id", [S]).then(r=>r.rows[0].id, e=>{console.log("category:", e.message.slice(0,70)); return null;}));
const exp = catId ? await c.query(`insert into public.expenses (school_id, category_id, description, amount, incurred_on, status, recorded_by)
  values ($1,$2,'S2 audit expense',25000,'2026-11-20','pending',$3) returning id`, [S, catId, rec]).then(r => r.rows[0].id, e => { console.log("expense insert:", e.message.slice(0,80)); return null; }) : null;
t("expense recorded", exp ?? "none");
await c.query("commit"); c.release();
if (exp) {
  // 1. the recorder cannot approve their own spend
  const rc = await as(rec);
  t("V3 recorder approves own expense", await rc.query("select public.decide_expense($1,'approved',$2)", [exp, "self approval attempt"]).then(()=>"ACCEPTED", e=>`${e.code}: ${e.message.replace(/\s+/g," ").slice(0,50)}`));
  await rc.query("rollback"); rc.release();
  // 2. approve twice
  const ac = await as(app);
  t("V3 approve once            ", await ac.query("select public.decide_expense($1,'approved',$2)", [exp, "approved by the head"]).then(()=>"ok", e=>e.code));
  t("V3 approve a SECOND time   ", await ac.query("select public.decide_expense($1,'approved',$2)", [exp, "approve again"]).then(()=>"ACCEPTED (double approval)", e=>`${e.code}: ${e.message.replace(/\s+/g," ").slice(0,50)}`));
  await ac.query("commit"); ac.release();
  // 3. replay the approval 10 more times after commit
  const ac2 = await as(app);
  const outs = []; for (let i=0;i<10;i++) outs.push(await ac2.query("select public.decide_expense($1,'approved',$2)", [exp, "replay approval"]).then(()=>"ok", e=>e.code));
  const audits = (await q("select count(*)::int n from public.audit_logs where school_id=$1 and entity_id=$2", [S, String(exp).slice(0,8).length?undefined:undefined]).catch(()=>({rows:[{n:"?"}]})));
  t("V2 replay approval x10     ", `${[...new Set(outs)].join(",")} (all refusals expected)`);
  await ac2.query("rollback"); ac2.release();
}
await cleanup(S, [rec, app]); await done();
