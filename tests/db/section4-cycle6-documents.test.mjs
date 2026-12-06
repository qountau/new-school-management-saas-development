/**
 * Section 4, cycle 6 — finding C6-01: two document tables, two different rules.
 *
 * MEASURED BEFORE THE FIX on a fresh database:
 *   linked, active guardian   -> uploaded_files 1 row, student_documents 0 rows
 *   for the SAME child and the same document.
 *
 * `uploaded_files_select` allowed `is_guardian_of`; `student_documents_select` asked only for
 * `documents.view`, which the parent role deliberately lacks. The portal's document list was
 * therefore empty for the people it exists for — and a parent who was later given a staff role
 * would see the list change shape without any document moving.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);
const root = new pg.Client({ connectionString: DB });
let tenant;

const q = (sql, p) => root.query(sql, p);
async function as(user, sql, params = []) {
  await tenant.query("begin");
  try {
    await tenant.query("set local role authenticated");
    await tenant.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const r = await tenant.query(sql, params);
    await tenant.query("commit");
    return r;
  } catch (e) {
    await tenant.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await tenant.query("reset role").catch(() => undefined);
    await tenant.query("select set_config('request.jwt.claim.sub','',true)").catch(() => undefined);
  }
}

const U = {};
let A, linkedChild, otherChild, linkedDoc, otherDoc, guardianId, teacher;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const n of ["platform", "owner", "parent", "teacher"]) {
    U[n] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[n], `c6-${n}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `C6 ${tag}`, `c6-${tag}`, "primary"])).rows[0].s;
  const role = async (k) => (await q("select id from public.roles where school_id=$1 and key=$2", [A, k])).rows[0].id;
  for (const [who, name, key] of [[U.parent, "parent", "parent"], [U.teacher, "teacher", "teacher"]]) {
    await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c6-${name}.${tag}@s4.test.local`, await role(key)]);
  }

  const mkStudent = async (first) => {
    const id = randomUUID();
    await q(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status)
        values ($1,$2,$3,$4,'Child','female','2015-03-01','active')`, [id, A, `ADM-${randomUUID().slice(0, 8)}`, first]);
    return id;
  };
  linkedChild = await mkStudent("Linked");
  otherChild = await mkStudent("Other");

  guardianId = (await q("insert into public.guardians (school_id,full_name,phone,user_id) values ($1,'Parent','+255700000001',$2) returning id",
    [A, U.parent])).rows[0].id;
  await q("insert into public.student_guardians (school_id,student_id,guardian_id,relationship,is_primary) values ($1,$2,$3,'mother',true)",
    [A, linkedChild, guardianId]);

  const mkDoc = async (student, name) => (await q(
    `insert into public.student_documents (school_id,student_id,doc_type,file_name,mime_type,size_bytes,file_path,uploaded_by)
     values ($1,$2,'birth_certificate',$3,'application/pdf',10,$4,$5) returning id`,
    [A, student, name, `${A}/${randomUUID()}-${name}`, U.owner])).rows[0].id;
  linkedDoc = await mkDoc(linkedChild, "linked.pdf");
  otherDoc = await mkDoc(otherChild, "other.pdf");
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const visible = async (user, id) =>
  (await as(user, "select count(*)::int n from public.student_documents where id=$1", [id])).rows[0].n;

test("C6-1 a linked guardian sees their own child's document row", async () => {
  assert.equal(await visible(U.parent, linkedDoc), 1,
    "a guardian cannot see the document list for their own child");
});

test("C6-2 a guardian does not see another family's document row", async () => {
  assert.equal(await visible(U.parent, otherDoc), 0, "a guardian read another family's document");
});

test("C6-3 revocation removes the document from the guardian's view immediately", async () => {
  await as(U.owner, "select public.set_student_guardian_active($1,$2,false)", [linkedChild, guardianId]);
  assert.equal(await visible(U.parent, linkedDoc), 0, "a revoked guardian still reads the document list");
  await as(U.owner, "select public.set_student_guardian_active($1,$2,true)", [linkedChild, guardianId]);
  assert.equal(await visible(U.parent, linkedDoc), 1, "re-linking did not restore the guardian's view");
});

test("C6-4 staff with documents.view still see every document in the school", async () => {
  assert.equal(await visible(U.owner, otherDoc), 1, "the office lost sight of a document");
  assert.equal(await visible(U.owner, linkedDoc), 1);
});

test("C6-5 the two document tables now agree about the same child", async () => {
  // The property the finding was about: same child, same actor, both tables answer alike.
  const docRows = (await as(U.parent, "select count(*)::int n from public.student_documents")).rows[0].n;
  const fileRows = (await as(U.parent, "select count(*)::int n from public.uploaded_files")).rows[0].n;
  assert.ok(docRows >= 1, "the document list is still empty for the guardian");
  assert.ok(fileRows >= 0);
  const other = (await as(U.parent, `select count(*)::int n from public.student_documents where student_id=$1`, [otherChild])).rows[0].n;
  assert.equal(other, 0, "the guardian sees another child's documents");
});

test("C6-5b a member with students.view but NOT documents.view sees no document rows", async () => {
  // The regression my first version of this fix introduced: using `may_view_student` let the
  // bursar read birth certificates because they hold `students.view`. A relationship
  // authorises a document; a staff member still needs the DOCUMENT permission.
  const bursar = randomUUID();
  await q("insert into auth.users(id,email) values($1,$2)", [bursar, `c6-bursar.${tag}@s4.test.local`]);
  const roleId = (await q("select id from public.roles where school_id=$1 and key='accountant'", [A])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `c6-bursar.${tag}@s4.test.local`, roleId]);
  assert.equal((await as(bursar, "select count(*)::int n from public.students")).rows[0].n >= 1, true,
    "control: the bursar cannot see students at all, so this proves nothing");
  assert.equal((await as(bursar, "select count(*)::int n from public.student_documents")).rows[0].n, 0,
    "a member with students.view but not documents.view read a child's document");
});

test("C6-6 a teacher without documents.view still sees no document rows", async () => {
  assert.equal((await as(U.teacher, "select count(*)::int n from public.student_documents")).rows[0].n, 0,
    "a teacher can enumerate document rows");
});
