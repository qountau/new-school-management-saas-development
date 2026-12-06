/**
 * Section 4 (owner decision) — retention and purge.
 *
 * MEASURED BEFORE: there was no purge job of any kind. `message_outbox.body` held the full
 * text of every SMS and email forever, `notifications.body` likewise, `audit_logs` grew
 * without bound, and an archived student row kept a child's name, date of birth and address
 * indefinitely.
 *
 * Two things the owner's brief assumed that this schema does not have:
 *   - there are NO soft-delete columns. "Soft-deleted older than 90 days" can only mean
 *     `students.status = 'archived'` and `uploaded_files.deletion_status = 'deleted'`.
 *   - `message_outbox_body_check` requires >= 2 characters, so a body cannot be nulled. It is
 *     replaced with a marker and the delivery record is kept.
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
let schoolId, ownerId, studentId;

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

before(async () => {
  await root.connect();
  ownerId = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [ownerId, `s4r-${tag}@s4.test.local`]);
  const platform = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [platform, `s4r-p.${tag}@s4.test.local`]);
  await root.query("insert into public.platform_admins(user_id) values($1)", [platform]);
  await root.query("begin");
  await root.query("select set_config('request.jwt.claim.sub',$1,true)", [platform]);
  schoolId = (await root.query("select public.platform_create_school($1,$2,$3,$4) s", [ownerId, `S4R ${tag}`, `s4r-${tag}`, "primary"])).rows[0].s;
  await root.query("commit");
  studentId = randomUUID();
  await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,address)
      values ($1,$2,$3,'Retain','Pupil','female','2015-01-01','active','12 Old Street')`, [studentId, schoolId, `ADM-${tag}`]);
});

after(async () => {
  await root.end().catch(() => undefined);
});

// MEASURED: a fixture that leaves a row in `queued` is invisible to this suite but very
// visible to the SMS dispatch suite, whose `claim_sms_outbox()` is global across schools — it
// saw 2 rows where it expected 1. Every fixture here is written as already delivered.
const message = async (body, ageDays) => {
  const id = randomUUID();
  await root.query(`insert into public.message_outbox (id,school_id,student_id,subject,body,channel,status,created_by,created_at)
      values ($1,$2,$3,'Fee reminder',$4,'sms','sent',$5, now() - make_interval(days => $6))`,
  [id, schoolId, studentId, body, ownerId, ageDays]);
  return id;
};
const notification = async (body, ageDays) => {
  const id = randomUUID();
  await root.query(`insert into public.notifications (id,school_id,user_id,kind,title,body,created_at)
      values ($1,$2,$3,'message','Reminder',$4, now() - make_interval(days => $5))`,
  [id, schoolId, ownerId, body, ageDays]);
  return id;
};
const bodyOf = async (id) => (await root.query("select body from public.message_outbox where id=$1", [id])).rows[0]?.body;
const notifBody = async (id) => (await root.query("select body from public.notifications where id=$1", [id])).rows[0]?.body;

describe("retention — message bodies", () => {
  test("R1 a body older than the policy is redacted and the delivery record survives", async () => {
    const old = await message("Your child owes 45,000 TZS, call +255700000003", 400);
    const fresh = await message("Your child owes 12,000 TZS", 10);

    const affected = Number(await one("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 100]));
    assert.ok(affected >= 1, "nothing was purged although a body was past the policy");

    assert.equal(await bodyOf(old), "[removed: retention]", "the old body is still in the table");
    assert.equal(await bodyOf(fresh), "Your child owes 12,000 TZS", "a body inside the policy window was redacted");

    const row = (await root.query("select status, sent_at, school_id, student_id from public.message_outbox where id=$1", [old])).rows[0];
    assert.equal(row.status, "sent", "the delivery record was destroyed with the body");
    assert.equal(row.school_id, schoolId);
    assert.equal(row.student_id, studentId);
  });

  test("R2 a dry run reports the count and changes nothing", async () => {
    const old = await message("A very old message body that should stay", 500);
    const before = await bodyOf(old);
    const would = Number(await one("select public.purge_message_bodies($1,$2,$3) as value", [365, true, 100]));
    assert.ok(would >= 1, "the dry run did not see the expiring row");
    assert.equal(await bodyOf(old), before, "a dry run mutated a body");
  });

  test("R3 the purge is idempotent — a second run reports nothing", async () => {
    await message("Another expired body", 400);
    await one("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 100]);
    const again = Number(await one("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 100]));
    assert.equal(again, 0, "a second identical purge still found work");
  });

  test("R4 the limit bounds one run so a large table cannot be purged in one statement", async () => {
    for (let i = 0; i < 3; i++) await message(`Bulk expired body ${i}`, 400);
    const done = Number(await one("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 1]));
    assert.equal(done, 1, "the limit was not honoured");
  });

  test("R5 a body is never nulled — the table's own CHECK forbids it", async () => {
    const old = await message("Nulled body check", 400);
    await one("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 100]);
    const body = await bodyOf(old);
    assert.notEqual(body, null, "the purge wrote a null into a NOT NULL-adjacent CHECK");
    assert.ok(body.length >= 2, "the purge produced a body shorter than the table allows");
  });

  test("R6 a retention window below the floor is refused", async () => {
    await assert.rejects(svc("select public.purge_message_bodies($1,$2,$3) as value", [1, false, 100]), /at least 30 days/);
    await assert.rejects(svc("select public.purge_message_bodies($1,$2,$3) as value", [365, false, 0]), /Limit out of range/);
  });
});

describe("retention — notifications", () => {
  test("R7 an old notification loses its body but keeps its read state", async () => {
    const old = await notification("Your child was marked absent", 400);
    await root.query("update public.notifications set read_at = now() where id=$1", [old]);
    await one("select public.purge_notification_bodies($1,$2,$3) as value", [365, false, 100]);
    const row = (await root.query("select body, read_at, kind, link from public.notifications where id=$1", [old])).rows[0];
    assert.equal(row.body, "", "the notification body was not cleared");
    assert.ok(row.read_at, "the read state was destroyed with the body");
    assert.equal(row.kind, "message");
  });

  test("R8 a fresh notification keeps its body", async () => {
    const fresh = await notification("Fees are due on Friday", 5);
    await one("select public.purge_notification_bodies($1,$2,$3) as value", [365, false, 100]);
    assert.equal(await notifBody(fresh), "Fees are due on Friday");
  });
});

describe("retention — audit logs", () => {
  test("R9 the audit log is REPORTED past the window, never deleted, because it is append-only", async () => {
    await root.query(`insert into public.audit_logs (school_id,actor_user_id,action,entity_type,entity_id,created_at)
        values ($1,$2,'student.update','student',$3, now() - interval '800 days')`, [schoolId, ownerId, studentId]);
    await root.query(`insert into public.audit_logs (school_id,actor_user_id,action,entity_type,entity_id,created_at)
        values ($1,$2,'student.update','student',$3, now() - interval '10 days')`, [schoolId, ownerId, studentId]);
    const before = (await root.query("select count(*)::int n from public.audit_logs where school_id=$1", [schoolId])).rows[0].n;
    const reported = Number(await one("select public.report_audit_logs_past_retention($1) as value", [730]));
    assert.ok(reported >= 1, "the old audit row was not reported");
    const after = (await root.query("select count(*)::int n from public.audit_logs where school_id=$1", [schoolId])).rows[0].n;
    assert.equal(after, before, "the audit log lost a row — it must be append-only");
  });

  test("R9b no tenant and no maintenance path can delete an audit row", async () => {
    // The trigger refuses even the owner role, which is why the job reports instead.
    await assert.rejects(
      root.query("delete from public.audit_logs where school_id=$1", [schoolId]),
      /append-only/,
    );
    await assert.rejects(svc("delete from public.audit_logs where school_id=$1", [schoolId]), /permission denied|append-only/);
  });
});

describe("retention — archived students", () => {
  test("R10 an archived student past the window with no references is deleted", async () => {
    const id = randomUUID();
    await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,address,updated_at)
        values ($1,$2,$3,'Gone','Child','male','2014-02-02','archived','Old address', now() - interval '200 days')`,
    [id, schoolId, `ADM-R10-${tag}`]);
    const removed = Number(await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]));
    assert.ok(removed >= 1, "the archived student was not purged");
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 0);
  });

  test("R11 an archived student with a live reference is never deleted", async () => {
    const id = randomUUID();
    await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,updated_at)
        values ($1,$2,$3,'Referenced','Child','female','2014-03-03','archived', now() - interval '200 days')`,
    [id, schoolId, `ADM-R11-${tag}`]);
    const guardian = randomUUID();
    await root.query(`insert into public.guardians (id,school_id,full_name,phone) values ($1,$2,'Kept Parent','+255700000009')`, [guardian, schoolId]);
    await root.query(`insert into public.student_guardians (school_id,student_id,guardian_id,relationship) values ($1,$2,$3,'mother')`,
      [schoolId, id, guardian]);
    await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 1,
      "a child who still has a guardian link was deleted");
  });

  test("R12 an ACTIVE student is never touched however old the row is", async () => {
    const id = randomUUID();
    await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,updated_at)
        values ($1,$2,$3,'Current','Child','male','2014-04-04','active', now() - interval '4000 days')`,
    [id, schoolId, `ADM-R12-${tag}`]);
    await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 1,
      "an active student was deleted by the archive purge");
  });

  test("R13 an archived student inside the window is kept", async () => {
    const id = randomUUID();
    await root.query(`insert into public.students (id,school_id,admission_number,first_name,last_name,gender,date_of_birth,status,updated_at)
        values ($1,$2,$3,'Recent','Archive','male','2014-05-05','archived', now() - interval '10 days')`,
    [id, schoolId, `ADM-R13-${tag}`]);
    await one("select public.purge_archived_students($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.students where id=$1", [id])).rows[0].n, 1,
      "an archive from last week was deleted");
  });
});

describe("retention — file rows", () => {
  test("R14 the metadata row of a removed object is purged only after the object is gone", async () => {
    const pending = randomUUID();
    const done = randomUUID();
    const schoolKey = schoolId;
    await root.query(`insert into public.uploaded_files (id,school_id,student_id,uploaded_by,purpose,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,deletion_status,deletion_requested_at,deletion_completed_at)
        values ($1,$2,$3,$4,'student_document','birth_certificate','a.pdf','application/pdf',10,repeat('a',64),$5,'pending', now() - interval '300 days', null)`,
    [pending, schoolId, studentId, ownerId, `uploads/${schoolKey}/${randomUUID()}-a.pdf`]);
    await root.query(`insert into public.uploaded_files (id,school_id,student_id,uploaded_by,purpose,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,deletion_status,deletion_requested_at,deletion_completed_at)
        values ($1,$2,$3,$4,'student_document','birth_certificate','b.pdf','application/pdf',10,repeat('b',64),$5,'deleted', now() - interval '300 days', now() - interval '200 days')`,
    [done, schoolId, studentId, ownerId, `uploads/${schoolKey}/${randomUUID()}-b.pdf`]);

    await one("select public.purge_deleted_file_rows($1,$2,$3) as value", [90, false, 100]);
    assert.equal((await root.query("select count(*)::int n from public.uploaded_files where id=$1", [pending])).rows[0].n, 1,
      "the row of an object that is still in the bucket was purged — the object is now orphaned");
    assert.equal((await root.query("select count(*)::int n from public.uploaded_files where id=$1", [done])).rows[0].n, 0,
      "the row of a removed object was not purged");
  });
});

describe("retention — the policy table", () => {
  test("R15 the policy is readable by a tenant but only writable as the owner role", async () => {
    const rows = (await root.query("select key, retain_days from public.retention_policy order by key")).rows;
    assert.deepEqual(rows.map((r) => r.key),
      ["archived_file", "archived_student", "audit_log", "message_body", "notification_body"]);
    const grant = (await root.query(
      "select privilege_type from information_schema.table_privileges where table_name='retention_policy' and grantee='authenticated'")).rows.map((r) => r.privilege_type);
    assert.deepEqual(grant, ["SELECT"], "a tenant can write the retention policy");
  });

  test("R16 the run log records what happened and is not tenant-readable", async () => {
    const id = Number(await one("select public.record_retention_run(null,$1,$2,$3,0,'running') as value", ["message-bodies", true, 365]));
    assert.ok(id > 0);
    await one("select public.record_retention_run($1,null,null,null,$2,'completed',null) as value", [id, 7]);
    const row = (await root.query("select job, dry_run, retain_days, rows_affected, status, completed_at from public.retention_runs where id=$1", [id])).rows[0];
    assert.equal(row.job, "message-bodies");
    assert.equal(row.rows_affected, 7);
    assert.equal(row.status, "completed");
    assert.ok(row.completed_at);
    const grant = (await root.query(
      "select privilege_type from information_schema.table_privileges where table_name='retention_runs' and grantee='authenticated'")).rows;
    assert.deepEqual(grant, [], "the retention run log is readable by a tenant");
  });

  test("R17 an invalid step status is refused", async () => {
    await assert.rejects(svc("select public.record_retention_run(null,'x',true,365,0,'bogus') as value"), /Invalid retention run status/);
  });
});
