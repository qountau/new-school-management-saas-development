// Cycle R9 regressions — a revoked guardian link must stop granting access to the
// guardian's own contact record, not only to the child's data.
//
// PRE-FIX behaviour (reproduced in .cache/r9-guardian-revoked.mjs against the
// schema at migration 043, as a `parent` member with an empty permission set):
//
//   before revocation:  select * from public.guardians where id = <own>  -> 1 row
//   set_student_guardian_active(<child>, <guardian>, false)
//   after  revocation:  select * from public.guardians where id = <own>  -> 1 row   <-- leak
//                       is_guardian_of(<school>, <child>)                -> false
//                       my_guardian_student_ids(<school>)                -> {}
//
// Root cause (S1-026): `guardians_select` is
//   has_permission(school_id,'students.view') or has_permission(school_id,'guardians.manage')
//   or ((user_id = auth.uid()) and is_school_member(school_id))
// — the third branch trusts `guardians.user_id` and never consults
// `student_guardians.active`. Revocation only flips `sg.active`; it never clears
// `guardians.user_id`, so the revoked account keeps a guaranteed SELECT of its own
// guardian row (full_name, phone, email, occupation, address) while every other
// guardian-derived helper correctly denies it.
//
// Scope, stated honestly: the leak is limited to that single record. The revoked
// parent sees no child rows, no invoices, no attendance, no results, no messages,
// and cannot read another family's guardian. It is recorded as High rather than
// Critical because the residual data — an adult's own contact details, plus
// confirmation that the record still exists — is real but not about the child.
import "dotenv/config";
import assert from "node:assert/strict";
import {after, before, describe, test} from "node:test";
import {randomUUID} from "node:crypto";
import pg from "pg";

const c = new pg.Client({connectionString: process.env.DATABASE_URL, statement_timeout: 20000});
const uid = () => randomUUID();
const tag = uid().slice(0, 8);
const U = {platform: uid(), owner: uid(), parent: uid(), other: uid()};
let S, guardian, otherGuardian, child, otherChild;

async function as(user, sql, params = []) {
  await c.query("savepoint r9");
  try {
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    const r = await c.query(sql, params);
    await c.query("release savepoint r9");
    return r;
  } catch (e) {
    await c.query("rollback to savepoint r9");
    throw e;
  } finally {
    await c.query("reset role");
  }
}
const root = (sql, params) => c.query(sql, params);

before(async () => {
  await c.connect();
  await c.query("begin");
  await root("insert into public.system_settings(key,value) values('online_payments_enabled','on') on conflict (key) do update set value='on'");
  for (const [name, id] of Object.entries(U)) {
    await root("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@r9.test`]);
    await root("insert into public.profiles(id,full_name) values($1,$2) on conflict (id) do nothing", [id, `R9 ${name}`]);
  }
  await root("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  S = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) id",
    [U.owner, `Cycle R9 ${tag}`, `r9-${tag}`, "primary"])).rows[0].id;

  const roles = Object.fromEntries((await root("select key,id from public.roles where school_id=$1", [S])).rows.map((r) => [r.key, r.id]));
  // Both accounts are permission-free parents.
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, `parent.${tag}@r9.test`, roles.parent]);
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [S, `other.${tag}@r9.test`, roles.parent]);

  guardian = uid();
  otherGuardian = uid();
  child = uid();
  otherChild = uid();
  await root("insert into public.guardians(id,school_id,full_name,email,phone,address,user_id) values($1,$2,'Revoked Parent',$3,'+255700111222','12 Secret Lane',$4)",
    [guardian, S, `parent.${tag}@r9.test`, U.parent]);
  await root("insert into public.guardians(id,school_id,full_name,email,user_id) values($1,$2,'Other Parent',$3,$4)",
    [otherGuardian, S, `other.${tag}@r9.test`, U.other]);
  await root("insert into public.students(id,school_id,admission_number,first_name,last_name,gender,date_of_birth) values($1,$2,$3,'R9','Child','female','2015-01-01'),($4,$2,$5,'R9','Other','male','2015-02-02')",
    [child, S, `R9${tag}`, otherChild, `R9B${tag}`]);
  await root("insert into public.student_guardians(school_id,student_id,guardian_id,relationship,active) values($1,$2,$3,'mother',true),($1,$4,$5,'father',true)",
    [S, child, guardian, otherChild, otherGuardian]);
});
after(async () => { await c.query("rollback"); await c.end(); });

describe("R9-01 a revoked guardian stops seeing the guardian record", () => {
  test("the link is active: the parent sees its own record and its child", async () => {
    // Positive control — the pre-revocation state must work, or the fix would be
    // indistinguishable from simply breaking guardian access.
    const own = await as(U.parent, "select full_name, phone from public.guardians where id=$1", [guardian]);
    assert.equal(own.rowCount, 1);
    assert.equal(own.rows[0].phone, "+255700111222");
    assert.equal((await as(U.parent, "select public.is_guardian_of($1,$2) v", [S, child])).rows[0].v, true);
    assert.deepEqual((await as(U.parent, "select public.my_guardian_student_ids($1) v", [S])).rows[0].v, [child]);
  });

  test("AFTER revocation the guardian row is no longer readable by that account", async () => {
    await as(U.owner, "select public.set_student_guardian_active($1,$2,false)", [child, guardian]);

    // PRE-FIX this returned 1 row containing the phone number and home address.
    assert.equal((await as(U.parent, "select full_name, phone, address from public.guardians where id=$1", [guardian])).rowCount, 0,
      "a revoked guardian must not read its own contact record");
    // Nor through an unfiltered scan, a count, or a predicate.
    assert.equal((await as(U.parent, "select id from public.guardians")).rowCount, 0);
    assert.equal((await as(U.parent, "select count(*)::int n from public.guardians")).rows[0].n, 0);
    assert.equal((await as(U.parent, "select id from public.guardians where phone like '+255%'")).rowCount, 0);
    // The helpers still agree, as they always did.
    assert.equal((await as(U.parent, "select public.is_guardian_of($1,$2) v", [S, child])).rows[0].v, false);
    assert.deepEqual((await as(U.parent, "select public.my_guardian_student_ids($1) v", [S])).rows[0].v, []);
  });

  test("revocation did not damage the record or the other family", async () => {
    // The row survives for staff to re-link, and the guard against cross-family
    // reads still holds in both directions.
    const kept = (await root("select full_name, phone, user_id is not null as claimed from public.guardians where id=$1", [guardian])).rows[0];
    assert.equal(kept.full_name, "Revoked Parent");
    assert.equal(kept.claimed, true, "revocation must not detach the account");
    assert.equal((await as(U.other, "select id from public.guardians where id=$1", [guardian])).rowCount, 0);
    const otherOwn = await as(U.other, "select full_name from public.guardians where id=$1", [otherGuardian]);
    assert.equal(otherOwn.rowCount, 1, "an active guardian still sees its own record");
  });

  test("re-linking restores access, so revocation is reversible", async () => {
    await as(U.owner, "select public.set_student_guardian_active($1,$2,true)", [child, guardian]);
    assert.equal((await as(U.parent, "select id from public.guardians where id=$1", [guardian])).rowCount, 1);
  });

  test("staff with guardians.manage still read the record after revocation", async () => {
    await as(U.owner, "select public.set_student_guardian_active($1,$2,false)", [child, guardian]);
    // The owner holds the full permission set; revocation must not blind staff.
    const staff = await as(U.owner, "select full_name from public.guardians where id=$1", [guardian]);
    assert.equal(staff.rowCount, 1, "staff access must not depend on the guardian's own link");
  });
});
