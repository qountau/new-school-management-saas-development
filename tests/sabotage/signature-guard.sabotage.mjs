/**
 * SABOTAGE TEST FOR THE SIGNATURE GUARD (Sweep 2's fix).
 *
 * Two things have to be true, and either alone is worthless:
 *
 *   A. the forgery is refused  — the operation that launders a record is RE-SIGNING an existing
 *      row as someone else;
 *   B. the honest write works  — the admin inserting with his own id, with no id at all, and
 *      naming a colleague at creation all succeed and read back as given.
 *
 * MEASURED (and this is why the rule changed): the first version also refused a client naming
 * someone else on INSERT. That broke a real feature — 16 db tests failed — because recording
 * "the colleague who took the admission" at creation is attribution, not impersonation. The
 * forgery that matters is re-signing a row that already exists.
 *
 * A guard that refuses everything passes A and breaks the product. A guard that allows
 * everything passes B and protects nothing. So each case is run three times: with the guard
 * live, with the guard REMOVED (must fail A), and with the guard live again (must pass both).
 *
 * Run:  node --import tsx tests/sabotage/signature-guard.sabotage.mjs
 */
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 30000 });
const uid = () => randomUUID();
const tag = uid().slice(0, 8);

const as = async (user, sql, params = []) => {
  await c.query("savepoint s");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint s");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint s");
    return { error: e };
  } finally {
    await c.query("reset role");
    await c.query("select set_config('request.jwt.claim.sub','',true)");
  }
};

let failures = 0;
const say = (ok, msg) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}`);
};

await c.connect();
await c.query("begin");

// ---- fixture: one school, an owner, and a school_admin who is NOT the owner
const owner = uid();
const admin = uid();
const platform = uid();
for (const [id, email] of [[owner, `own-${tag}@sig.test`], [admin, `adm-${tag}@sig.test`], [platform, `pla-${tag}@sig.test`]]) {
  await c.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
}
// Provisioning is a platform action: the caller must be a platform admin, and the new school
// is attributed to the OWNER it was created for (schools.created_by = "provisioned for").
await c.query("insert into public.platform_admins(user_id) values($1)", [platform]);
const created = await as(platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma') id",
  [owner, `Sig ${tag}`, `sig-${tag}`]);
if (created.error) throw new Error(`fixture: platform_create_school ${created.error.code} ${created.error.message}`);
const school = created.rows[0].id;
const adminRole = (await c.query("select id from public.roles where school_id=$1 and key='school_admin'", [school])).rows[0].id;
const add = await as(owner, "select public.add_school_member($1,$2,$3)", [school, `adm-${tag}@sig.test`, adminRole]);
if (add.error) throw new Error(`fixture: ${add.error.message}`);

const newStudent = (signer) =>
  as(admin, `insert into public.students(school_id,first_name,last_name,gender,date_of_birth,created_by)
    values($1,'Sab','Otage','female','2016-01-01',$2) returning id`, [school, signer]);

const readCreator = async (id) =>
  (await c.query("select created_by from public.students where id=$1", [id])).rows[0]?.created_by ?? null;

// ---------------------------------------------------------------- A + B with the guard live
console.log("with the guard live");

const attributed = await newStudent(owner);
say(!attributed.error && (await readCreator(attributed.rows?.[0]?.id)) === owner,
  `naming the colleague who took the admission is allowed at creation (${attributed.error?.code ?? "ok"})`);

const honest = await newStudent(admin);
say(!honest.error, `an honest insert succeeds (${honest.error?.code ?? "ok"})`);
if (honest.rows?.[0]?.id) {
  const who = await readCreator(honest.rows[0].id);
  say(who === admin, "and reads back signed by the admin who wrote it");
}

const anonymous = await as(admin, `insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
  values($1,'No','Signature','male','2016-02-02') returning id`, [school]);
say(!anonymous.error, `an insert that omits the signature succeeds (${anonymous.error?.code ?? "ok"})`);
if (anonymous.rows?.[0]?.id) {
  say((await readCreator(anonymous.rows[0].id)) === admin,
    "and the session supplies the author rather than leaving it null");
}

// re-signing an existing row: THIS is the forgery
const victim = honest.rows?.[0]?.id;
const resign = await as(admin, "update public.students set created_by=$1 where school_id=$2 and id=$3",
  [owner, school, victim]);
const afterResign = await readCreator(victim);
say(afterResign === admin,
  `re-signing an existing row is refused or undone (${resign.error?.code ?? "update accepted"}, signature is ${afterResign === admin ? "unchanged" : "FORGED"})`);

// a plain update must still work
const plain = await as(admin, "update public.students set first_name='Renamed' where school_id=$1 and id=$2", [school, victim]);
say(!plain.error && plain.rowCount === 1, `an ordinary update still works (${plain.error?.code ?? `${plain.rowCount} row`})`);

// ---------------------------------------------------------------- how many layers?
// MEASURED: dropping the trigger alone did not let the forgery through — `authenticated` has
// no UPDATE grant on students.created_by (it is INSERT + SELECT only), so the column grant
// refuses first. The trigger is the SECOND layer. Removing both is what proves the trigger does
// anything; removing either alone would understate the defence.
console.log("\nwith the guard layers removed (the sabotage)");
const grants = (await c.query(`select grantee, privilege_type from information_schema.column_privileges
  where table_schema='public' and table_name='students' and column_name='created_by' and grantee in ('authenticated','public')`)).rows;
say(!grants.some((g) => g.privilege_type === "UPDATE"),
  "layer 1: authenticated holds no UPDATE grant on students.created_by");
await c.query("drop trigger if exists students_signature_created_by on public.students");
await c.query("grant update (created_by) on public.students to authenticated");
const bare = await as(admin, "update public.students set created_by=$1 where school_id=$2 and id=$3",
  [owner, school, victim]);
console.log(`        (sabotage update: ${bare.error ? bare.error.code + " " + bare.error.message : "accepted"}, rowCount ${bare.rowCount})`);
say(!bare.error && (await readCreator(victim)) === owner,
  "with the trigger gone the row IS re-signed as the owner — so case A measures the trigger");

// ---------------------------------------------------------------- restore and re-verify
await c.query("revoke update (created_by) on public.students from authenticated");
await c.query(`create trigger students_signature_created_by before insert or update on public.students
  for each row execute function public.enforce_signature_integrity('created_by','immutable')`);
// A fresh row: the sabotage above genuinely re-signed `victim`, and the restored guard now
// correctly refuses to change it back. Asserting on `victim` would measure the damage, not the
// guard. MEASURED: the first version of this case did exactly that and failed for its own reason.
const fresh = await as(admin, `insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
  values($1,'Fresh','Row','male','2016-03-03') returning id`, [school]);
const freshId = fresh.rows?.[0]?.id;
await as(admin, "update public.students set created_by=$1 where school_id=$2 and id=$3", [owner, school, freshId]);
say((await readCreator(freshId)) === admin, "on a fresh row the re-sign is refused again after restore");

const stillWorks = await newStudent(admin);
say(!stillWorks.error, "and honest writes still work after restore");

// ------------------------------------------------------------------- the provisioning path
const second = await as(platform, "select public.platform_create_school($1,$2,$3,'primary','Dodoma') id",
  [owner, `Sig2 ${tag}`, `sig2-${tag}`]);
say(!second.error, `platform_create_school still provisions (schools.created_by is "provisioned for", ${second.error?.code ?? "ok"})`);
say(second.rows?.[0]?.id
  ? (await c.query("select created_by from public.schools where id=$1", [second.rows[0].id])).rows[0].created_by === owner
  : false, "and the new school is attributed to its owner");

await c.query("rollback");
await c.end();
console.log(`\n${failures ? `${failures} FAILURE(S)` : "guard proven in both directions"}`);
process.exitCode = failures ? 1 : 0;
