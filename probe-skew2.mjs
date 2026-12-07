import pg from "pg";
import { randomUUID } from "node:crypto";
const p = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const q = (s, a) => p.query(s, a);
const tag = randomUUID().slice(0, 8);
const S = randomUUID(), U = randomUUID();
await q("begin"); await q("set local session_replication_role = replica");
await q("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [S, `Skew ${tag}`, `skew-${tag}`]);
await q("insert into public.school_settings (school_id) values ($1)", [S]);
await q("insert into auth.users (id,email) values ($1,$2) on conflict do nothing", [U, `skew-${tag}@example.invalid`]);
const mem = (await q("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, U])).rows[0].id;
const R = (await q("insert into public.roles (school_id,key,name) values ($1,'school_admin','Admin') returning id", [S])).rows[0].id;
const perms = (await q("select key from public.permissions where key like 'finance.%'")).rows.map(r => r.key);
await q("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,pr.id from public.permissions pr where pr.key=any($3::text[])", [S, R, perms]);
await q("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mem, R]);
await q("commit");
const pupil = (await q("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Skew','P','male','2011-01-01','active','SK1') returning id", [S])).rows[0].id;
const yr = (await q("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
await q(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
  values ($1,$2,$3,'TZS',500000,'issued','2026-10-01','2026-10-31','SKEW-1')`, [S, pupil, yr]);

const open = async () => {
  const c = await p.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U]);
  await c.query("select set_config('app.money_backdate_reason','measured race, cycle 18',$1)", [true]);
  return c;
};
const NOV = "2026-11-15";
const a = await open();
const aRes = await a.query("select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8,$9)",
  [S, pupil, 50000, 'cash', null, NOV, 'Bursar', 'sk-' + tag, null]).then(() => "inserted (uncommitted)", e => `REFUSED ${e.code}`);
console.log("A record_payment(2026-11-15):", aRes);

// B tries to close November WHILE A is in flight. With the fix it must WAIT.
const b = await open();
const bPromise = b.query("select public.close_financial_period($1,$2,$3,$4)", [S, 2026, 11, "close during in-flight payment"])
  .then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, msg: e.message.slice(0, 60) }));
const raced = await Promise.race([bPromise.then(() => "B finished"), new Promise(r => setTimeout(() => r("B is still waiting (blocked by A's lock)"), 1500))]);
console.log("while A is uncommitted:", raced);

// A commits; B may now proceed
await a.query("commit"); a.release();
const bOut = await bPromise;
console.log("B close result:", bOut.ok ? "closed AFTER the payment committed" : `REFUSED ${bOut.code}: ${bOut.msg}`);
await b.query("commit").catch(() => {}); b.release();

const pays = (await q("select count(*)::int n from public.payments where school_id=$1 and received_on=$2", [S, NOV])).rows[0].n;
const per = (await q("select status from public.financial_periods where school_id=$1 and period_year=2026 and period_month=11", [S])).rows[0];
console.log("→ payments in November:", pays, "| November:", per?.status ?? "(no row)");
console.log(pays === 1 && per?.status === "closed" ? "CORRECT: the payment is inside the month, then the month closed" : "STILL WRONG");

await q("begin"); await q("set local session_replication_role = replica");
for (const t of ["payments", "payment_allocations", "financial_periods", "financial_period_events", "academic_years", "invoices", "students", "membership_roles", "role_permissions", "roles", "school_memberships", "school_settings", "schools", "audit_logs"])
  await q(`delete from public.${t} where ${t === "schools" ? "id" : "school_id"}=$1`, [S]).catch(() => {});
await q("delete from auth.users where id=$1", [U]).catch(() => {});
await q("commit");
await p.end();
