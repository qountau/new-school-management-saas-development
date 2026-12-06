/**
 * Section 4, cycle 2 — finding C2-04: the archived-student purge had two holes.
 *
 * The purge I wrote in cycle 1 checked five tables (invoices, payments, student_documents,
 * student_guardians, exam_results) before deleting an archived child. Measuring the real
 * foreign keys showed that is both too little and, in the wrong place, too much:
 *
 *   TOO LITTLE: `exam_results`, `message_outbox` and `uploaded_files` reference students with
 *   ON DELETE CASCADE, so deleting the child silently deletes that data. A purge that
 *   cascades is a purge that destroys records nobody asked it to touch — and my own check on
 *   exam_results does not help for the other two.
 *
 *   FRAGILE: `student_documents` and `attendance_records` are ON DELETE RESTRICT, so a child
 *   who still has a document makes the DELETE raise — and because the whole purge runs in one
 *   statement, one such row aborts the purge for EVERY child, every night, forever. The job
 *   would look healthy in the log and delete nothing.
 *
 * The fix: enumerate every referencing table, and skip per-child rather than per-statement.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const root = new pg.Client({ connectionString: DB });
const tag = randomUUID().slice(0, 8);
let schoolId, ownerId;

const svc = async (sql, params = []) => {
  await root.query("begin");
  try {
    await root.query("set local role maintenance_service");
    const r = await root.query(sql, params);
    await root.query("commit");
    return r;
  } catch (e) {
    await root.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await root.query("reset role").catch(() => undefined);
  }
};
const one = async (sql, params = []) => (await svc(sql, params)).rows[0]?.value ?? null;

async function archivedStudent(ageDays) {
  const id = randomUUID();
  await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,updated_at)
      values ($1,$2,$3,'Cycle2','Child','female','2014-01-01','archived', now() - make_interval(days => $4))`,
  [id, schoolId, `ADM-${randomUUID().slice(0, 8)}`, ageDays]);
  return id;
}

before(async () => {
  await root.connect();
  ownerId = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [ownerId, `c2r-owner.${tag}@s4.test.local`]);
  const platform = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [platform, `c2r-p.${tag}@s4.test.local`]);
  await root.query("insert into public.platform_admins(user_id) values($1)", [platform]);
  await root.query("begin");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [platform]);
  schoolId = (await root.query("select public.platform_create_school($1,$2,$3,$4) s", [ownerId, `C2R ${tag}`, `c2r-${tag}`, "primary"])).rows[0].s;
  await root.query("commit");
});

after(async () => {
  await root.end().catch(() => undefined);
});

describe("cycle 2 — the archived-student purge and real foreign keys", () => {
  test("R2-1 a child with a document is skipped, and the purge still deletes the next child", async () => {
    const withDoc = await archivedStudent(200);
    const clean = await archivedStudent(200);
    await root.query(`insert into public.uploaded_files (school_id,student_id,uploaded_by,purpose,doc_type,file_name,mime_type,size_bytes,sha256,storage_path)
        values ($1,$2,$3,'student_document','birth_certificate','c.pdf','application/pdf',10,repeat('c',64),$4)`,
    [schoolId, withDoc, ownerId, `uploads/${schoolId}/${randomUUID()}-c.pdf`]);

    // Before the fix this raised and aborted the whole purge.
    const removed = Number(await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]));
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [withDoc])).rows[0].n, 1,
      "a child who still has a document was deleted, cascading the document away");
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [clean])).rows[0].n, 0,
      "one restricted child blocked the purge for every other child");
    assert.ok(removed >= 1, "the purge reported nothing although it deleted a child");
  });

  test("R2-2 a child with an attendance record is skipped, not cascaded", async () => {
    const id = await archivedStudent(200);
    const cls = (await root.query(`insert into public.classes (school_id,name,level_group,level_order) values ($1,'C2','primary',1) returning id`, [schoolId])).rows[0].id;
    const session = (await root.query(`insert into public.attendance_sessions (school_id,class_id,attendance_date,taken_by)
        values ($1,$2,'2026-02-02',$3) returning id`, [schoolId, cls, ownerId])).rows[0].id;
    await root.query(`insert into public.attendance_records (school_id,session_id,student_id,status,marked_by)
        values ($1,$2,$3,'present',$4)`, [schoolId, session, id, ownerId]);

    await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 1,
      "a child with attendance history was deleted");
    assert.equal((await root.query("select count(*)::int n from public.attendance_records where student_id=$1", [id])).rows[0].n, 1,
      "the attendance record was cascaded away");
  });

  test("R2-3 a child with a queued message is not deleted as if it were unreferenced", async () => {
    const id = await archivedStudent(200);
    await root.query(`insert into public.message_outbox (school_id,student_id,subject,body,channel,status,created_by)
        values ($1,$2,'Fee reminder','Please pay the outstanding balance','sms','sent',$3)`, [schoolId, id, ownerId]);
    // 'sent', not 'queued': `claim_sms_outbox()` is global across schools and another suite
    // would claim this row. MEASURED — a 'queued' fixture here made "claim is atomic" see 2.
    await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 1,
      "a child with a message in the outbox was deleted, cascading the delivery record away");
  });

  test("R2-4 the run reports a truthful count when it skips some and deletes others", async () => {
    const blocked = await archivedStudent(200);
    await root.query(`insert into public.uploaded_files (school_id,student_id,uploaded_by,purpose,doc_type,file_name,mime_type,size_bytes,sha256,storage_path)
        values ($1,$2,$3,'student_document','medical','d.pdf','application/pdf',10,repeat('d',64),$4)`,
    [schoolId, blocked, ownerId, `uploads/${schoolId}/${randomUUID()}-d.pdf`]);
    const free = await archivedStudent(200);
    const reported = Number(await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]));
    const freeGone = (await root.query("select count(*)::int n from public.students where id=$1", [free])).rows[0].n === 0;
    assert.ok(reported >= 1 && freeGone, "the reported count and reality disagree");
  });
});
