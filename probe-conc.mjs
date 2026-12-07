import pg from "pg";
import { randomUUID } from "node:crypto";
const p = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const q = (s, a) => p.query(s, a);
const tag = randomUUID().slice(0, 8);
const S = randomUUID(), U = randomUUID(), Y = randomUUID();
await q("begin"); await q("set local session_replication_role = replica");
await q("insert into public.schools (id,name,slug,school_type,status) values ($1,$2,$3,'secondary','active')", [S, `Conc ${tag}`, `conc-${tag}`]);
await q("insert into public.school_settings (school_id) values ($1)", [S]);
await q("insert into auth.users (id,email) values ($1,$2) on conflict do nothing", [U, `conc-${tag}@example.invalid`]);
await q("insert into public.academic_years (id,school_id,name,starts_on,ends_on,is_current) values ($1,$2,'2026','2026-01-01','2026-12-31',true)", [Y, S]);
const C = (await q("insert into public.classes (school_id,name,level_group,level_order) values ($1,'Form 1','secondary',1) returning id", [S])).rows[0].id;
const mem = (await q("insert into public.school_memberships (school_id,user_id,status) values ($1,$2,'active') returning id", [S, U])).rows[0].id;
const R = (await q("insert into public.roles (school_id,key,name) values ($1,'school_admin','Admin') returning id", [S])).rows[0].id;
await q("insert into public.role_permissions (school_id,role_id,permission_id) select $1,$2,pr.id from public.permissions pr where pr.key = any($3::text[])", [S, R, ["students.view", "students.update", "finance.view", "finance.manage_fees"]]);
await q("insert into public.membership_roles (school_id,membership_id,role_id) values ($1,$2,$3)", [S, mem, R]);
await q("commit");

// a pupil to race two edits against
const st = (await q("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Race','Pupil','male','2011-01-01','active','C1') returning id, updated_at", [S])).rows[0];
console.log("pupil:", st.id, "version:", st.updated_at?.toISOString?.() ?? st.updated_at);

// the RPC's signature, from the live catalog
const sig = (await q(`select pg_get_function_arguments(p.oid) a from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='update_student'`)).rows[0].a;
console.log("update_student(", sig, ")");

async function asUser(fn) {
  const c = await p.connect();
  await c.query("begin");
  await c.query("set local role authenticated");
  await c.query("select set_config('request.jwt.claim.sub',$1,true)", [U]);
  await c.query("select set_config('request.jwt.claim.role','authenticated',true)");
  return { c, done: async () => { await c.query("commit").catch(() => {}); c.release(); } };
}

// TWO CONNECTIONS, SAME VERSION, TRULY CONCURRENT
const a = await asUser(), b = await asUser();
const sql = "select public.update_student($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)";
const args = (first, ver) => [st.id, first, null, "Pupil", "male", "2011-01-01", null, null, null, ver];
const pa = a.c.query(sql, args("Alice", st.updated_at)).then(() => "ok", e => `${e.code}:${e.message.slice(0, 40)}`);
const pb = b.c.query(sql, args("Bob", st.updated_at)).then(() => "ok", e => `${e.code}:${e.message.slice(0, 40)}`);
const [ra, rb] = await Promise.all([pa, pb]);
console.log("A:", ra);
console.log("B:", rb);
await a.done(); await b.done();
const after = (await q("select first_name, updated_at from public.students where id=$1", [st.id])).rows[0];
console.log("final name:", after.first_name);
// cleanup
await q("begin"); await q("set local session_replication_role = replica");
for (const t of ["student_enrollments","students","classes","academic_years","membership_roles","role_permissions","roles","school_memberships","school_settings","schools"]) await q(`delete from public.${t} where ${t==="schools"?"id":"school_id"}=$1`, [S]).catch(()=>{});
await q("delete from auth.users where id=$1", [U]).catch(()=>{});
await q("commit");
await p.end();
