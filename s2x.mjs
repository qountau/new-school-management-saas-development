// Section 2 deep-audit harness. Scratch file: not to be committed.
import pg from "pg";
import { randomUUID } from "node:crypto";
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
export const q = (s, a) => pool.query(s, a);
export const tag = () => randomUUID().slice(0, 8);

export async function school({ name = "S2", perms } = {}) {
  const S = randomUUID(), admin = randomUUID();
  await q("begin"); await q("set local session_replication_role = replica");
  await q("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [S, `${name} ${S.slice(0,4)}`, `s2-${S.slice(0,8)}`]);
  await q("insert into public.school_settings (school_id) values ($1)", [S]);
  await q("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [admin, `s2-${S.slice(0,8)}@example.invalid`]);
  const r = (await q("insert into public.roles (school_id,key,name) values ($1,'school_admin','Administrator') returning id", [S])).rows[0].id;
  const m = (await q("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, admin])).rows[0].id;
  await q("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key like 'finance.%' or p.key in ('reports.export','reports.view')", [S, r]);
  await q("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, m, r]);
  await q("commit");
  const student = (await q("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'S2','Pupil','male','2011-01-01','active','S2-1') returning id", [S])).rows[0].id;
  const year = (await q("insert into public.academic_years (school_id,name,starts_on,ends_on,is_current) values ($1,'2026','2026-01-01','2026-12-31',true) returning id", [S])).rows[0].id;
  return { S, admin, student, year };
}

// a user with an explicit permission list
export const PERMS = {
  admin: ["students.view","finance.view","finance.manage_fees","finance.record_payment","finance.manage_expenses","finance.approve_refund","reports.view","reports.export","settings.manage"],
  bursar: ["students.view","finance.view","finance.manage_fees","finance.record_payment","finance.manage_expenses","reports.view","reports.export"],
  head: ["students.view","finance.view","finance.manage_fees","finance.approve_refund","finance.record_payment","reports.view"],
};

export async function actor(S, keys) {
  const U = randomUUID();
  await q("insert into auth.users (id,email) values ($1,$2) on conflict (id) do nothing", [U, `u-${U.slice(0,8)}@example.invalid`]);
  const m = (await q("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, U])).rows[0].id;
  const r = (await q("insert into public.roles (school_id,key,name) values ($1,$2,'Role') returning id", [S, `r_${U.slice(0,8)}`])).rows[0].id;
  if (keys.length) await q("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,p.id from public.permissions p where p.key = any($3::text[])", [S, r, keys]);
  await q("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, m, r]);
  return U;
}

export async function as(U, opts = {}) {
  const c = await pool.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U]);
  await c.query("select set_config('app.money_backdate_reason',$1,true)", [opts.reason ?? "s2 deep audit"]);
  return c;
}

export async function invoice(S, student, year, total, { number = "S2-INV-1", due = "2026-10-31", issued = "2026-10-01" } = {}) {
  return (await q(`insert into public.invoices (school_id,student_id,academic_year_id,currency,total_amount,status,issued_on,due_on,invoice_number)
    values ($1,$2,$3,'TZS',$4,'issued',$5,$6,$7) returning id`, [S, student, year, total, issued, due, number])).rows[0].id;
}

export async function cleanup(S, users = []) {
  const c = await pool.connect();
  await c.query("begin"); await c.query("set local session_replication_role = replica");
  const tbls = (await c.query(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and exists (select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='school_id' and not a.attisdropped)`)).rows.map(x => x.relname);
  let n = 0;
  for (const t of tbls) {
    if (t === "schools") continue;
    await c.query("savepoint s");
    try { n += (await c.query(`delete from public."${t}" where school_id=$1`, [S])).rowCount; await c.query("release savepoint s"); }
    catch { await c.query("rollback to savepoint s"); }
  }
  await c.query("delete from public.schools where id=$1", [S]);
  for (const u of users) await c.query("delete from auth.users where id=$1", [u]).catch(() => {});
  await c.query("commit"); c.release();
  return n;
}
export const done = () => pool.end();
