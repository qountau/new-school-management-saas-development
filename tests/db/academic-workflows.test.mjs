import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";

const connectionString = process.env.DATABASE_URL;
const root = new pg.Client({ connectionString });
const tag = randomUUID().slice(0, 8);
const U = {};
let schoolA, schoolB, year, otherYear, term, classA, classB, streamA, subjectA, subjectB, memberA;

async function ownerQuery(user, text, params = []) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    const result = await client.query(text, params);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function user(name) {
  const id = randomUUID();
  await root.query("insert into auth.users(id,email) values($1,$2)", [id, `${name}.${tag}@test.local`]);
  return id;
}

async function beginAs(userId) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  await client.query("begin");
  await client.query("set local role authenticated");
  await client.query("select set_config('request.jwt.claim.sub',$1,true)", [userId]);
  return client;
}

async function waitUntilBlocked(pid) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const row = (await root.query(
      "select wait_event_type, wait_event from pg_stat_activity where pid=$1 and wait_event_type='Lock'",
      [pid],
    )).rows[0];
    if (row) return row;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`backend ${pid} never reached a database wait barrier`);
}

const rejectCode = (promise, ...codes) => assert.rejects(promise, (error) => codes.includes(error.code));

before(async () => {
  await root.connect();
  U.platform = await user("academic-platform");
  U.ownerA = await user("academic-owner-a");
  U.ownerB = await user("academic-owner-b");
  await root.query("insert into public.platform_admins(user_id) values($1)", [U.platform]);

  schoolA = (await ownerQuery(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id",
    [U.ownerA, `Academic A ${tag}`, `academic-a-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].id;
  schoolB = (await ownerQuery(U.platform,
    "select public.platform_create_school($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) id",
    [U.ownerB, `Academic B ${tag}`, `academic-b-${tag}`, "primary", null, null, null, null, "trial", 30])).rows[0].id;

  year = (await ownerQuery(U.ownerA,
    "insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'2026','2026-01-01','2026-12-31',true) returning id",
    [schoolA])).rows[0].id;
  otherYear = (await ownerQuery(U.ownerA,
    "insert into public.academic_years(school_id,name,starts_on,ends_on) values($1,'2027','2027-01-01','2027-12-31') returning id",
    [schoolA])).rows[0].id;
  term = (await ownerQuery(U.ownerA,
    "insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on) values($1,$2,'Term 1',1,'2026-01-10','2026-04-10') returning id",
    [schoolA, year])).rows[0].id;
  classA = (await ownerQuery(U.ownerA,
    "insert into public.classes(school_id,name,level_group,level_order) values($1,'Class A','primary',1) returning id",
    [schoolA])).rows[0].id;
  classB = (await ownerQuery(U.ownerA,
    "insert into public.classes(school_id,name,level_group,level_order) values($1,'Class B','primary',2) returning id",
    [schoolA])).rows[0].id;
  streamA = (await ownerQuery(U.ownerA,
    "insert into public.streams(school_id,class_id,name) values($1,$2,'Blue') returning id",
    [schoolA, classA])).rows[0].id;
  subjectA = (await ownerQuery(U.ownerA,
    "insert into public.subjects(school_id,name,code) values($1,'Mathematics','MATH') returning id",
    [schoolA])).rows[0].id;
  subjectB = (await ownerQuery(U.ownerA,
    "insert into public.subjects(school_id,name,code) values($1,'Science','SCI') returning id",
    [schoolA])).rows[0].id;
  await ownerQuery(U.ownerA,
    "insert into public.class_subjects(school_id,class_id,subject_id) values($1,$2,$3),($1,$4,$5)",
    [schoolA, classA, subjectA, classB, subjectB]);
  memberA = (await root.query(
    "select id from public.school_memberships where school_id=$1 and user_id=$2",
    [schoolA, U.ownerA])).rows[0].id;
});

after(async () => {
  await root.query("delete from public.schools where id in ($1,$2)", [schoolA, schoolB]).catch(() => undefined);
  await root.query("delete from public.platform_admins where user_id=$1", [U.platform]).catch(() => undefined);
  await root.query("delete from auth.users where id=any($1::uuid[])", [[U.platform, U.ownerA, U.ownerB]]).catch(() => undefined);
  await root.end();
});

describe("academic year and term database invariants", { concurrency: false }, () => {
  test("accepts a valid term and rejects dates outside the parent year", async () => {
    const valid = await ownerQuery(U.ownerA,
      "insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on) values($1,$2,'Term 2',2,'2026-05-01','2026-08-01') returning id",
      [schoolA, year]);
    assert.equal(valid.rowCount, 1);
    await rejectCode(ownerQuery(U.ownerA,
      "insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on) values($1,$2,'Too early',3,'2025-12-20','2026-02-01')",
      [schoolA, year]), "23514");
    await rejectCode(ownerQuery(U.ownerA,
      "insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on) values($1,$2,'Too late',4,'2026-09-01','2027-01-02')",
      [schoolA, year]), "23514");
  });

  test("rejects a current term in a non-current year and unsafe parent date shrink", async () => {
    await rejectCode(ownerQuery(U.ownerA,
      "insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current) values($1,$2,'Future current',1,'2027-01-10','2027-04-10',true)",
      [schoolA, otherYear]), "23514");
    await rejectCode(ownerQuery(U.ownerA,
      "update public.academic_years set starts_on='2026-02-01' where school_id=$1 and id=$2",
      [schoolA, year]), "23514");
    const unchanged = (await root.query("select starts_on::text from public.academic_years where id=$1", [year])).rows[0];
    assert.equal(unchanged.starts_on, "2026-01-01");
  });

  test("serializes term activation against concurrent year deactivation", async () => {
    const a = await beginAs(U.ownerA);
    const b = await beginAs(U.ownerA);
    try {
      await a.query("update public.terms set is_current=true where school_id=$1 and id=$2", [schoolA, term]);
      const bPid = b.processID;
      const yearChange = b.query("update public.academic_years set is_current=false where school_id=$1 and id=$2", [schoolA, year]);
      await waitUntilBlocked(bPid);
      await a.query("commit");
      await assert.rejects(yearChange, (error) => error.code === "23514");
      await b.query("rollback");
      const state = (await root.query(
        `select y.is_current year_current, t.is_current term_current
         from public.academic_years y join public.terms t on t.academic_year_id=y.id
         where y.id=$1 and t.id=$2`, [year, term])).rows[0];
      assert.deepEqual(state, { year_current: true, term_current: true });
    } finally {
      if (!a.ended) await a.query("rollback").catch(() => undefined);
      if (!b.ended) await b.query("rollback").catch(() => undefined);
      await a.end();
      await b.end();
      await ownerQuery(U.ownerA, "update public.terms set is_current=false where school_id=$1 and id=$2", [schoolA, term]);
    }
  });
});

describe("timetable interval invariants", { concurrency: false }, () => {
  test("rejects class, teacher, and normalized-room overlap across period numbers", async () => {
    await ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,room,starts_at,ends_at)
       values($1,$2,$3,1,1,$4,$5,'Lab One','09:00','10:00')`,
      [schoolA, year, classA, subjectA, memberA]);

    await rejectCode(ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,1,2,$4,'09:30','10:30')`,
      [schoolA, year, classA, subjectA]), "23505");
    await rejectCode(ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,starts_at,ends_at)
       values($1,$2,$3,1,3,$4,$5,'09:30','10:30')`,
      [schoolA, year, classB, subjectB, memberA]), "23505");
    await rejectCode(ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,room,starts_at,ends_at)
       values($1,$2,$3,1,4,$4,'  LAB ONE  ','09:15','09:45')`,
      [schoolA, year, classB, subjectB]), "23505");
  });

  test("allows adjacent intervals and rejects class-wide overlap with a stream", async () => {
    const adjacent = await ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,room,starts_at,ends_at)
       values($1,$2,$3,1,5,$4,$5,'Lab One','10:00','11:00') returning id`,
      [schoolA, year, classB, subjectB, memberA]);
    assert.equal(adjacent.rowCount, 1);

    await ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,2,1,$4,'08:00','09:00')`, [schoolA, year, classA, subjectA]);
    await rejectCode(ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,stream_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,$4,2,2,$5,'08:30','09:30')`,
      [schoolA, year, classA, streamA, subjectA]), "23505");
  });

  test("rejects unattached subjects and rechecks time-only updates", async () => {
    await rejectCode(ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,3,1,$4,'07:00','08:00')`,
      [schoolA, year, classA, subjectB]), "23514");

    await ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,3,2,$4,'08:00','09:00')`, [schoolA, year, classA, subjectA]);
    const movable = (await ownerQuery(U.ownerA,
      `insert into public.timetable_slots
       (school_id,academic_year_id,class_id,weekday,period,subject_id,starts_at,ends_at)
       values($1,$2,$3,3,3,$4,'09:00','10:00') returning id`,
      [schoolA, year, classA, subjectA])).rows[0].id;
    await rejectCode(ownerQuery(U.ownerA,
      "update public.timetable_slots set starts_at='08:30' where school_id=$1 and id=$2",
      [schoolA, movable]), "23505");
  });

  test("serializes concurrent overlapping inserts in one day domain", async () => {
    const a = await beginAs(U.ownerA);
    const b = await beginAs(U.ownerA);
    try {
      await a.query(
        `insert into public.timetable_slots
         (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,starts_at,ends_at)
         values($1,$2,$3,4,1,$4,$5,'11:00','12:00')`,
        [schoolA, year, classA, subjectA, memberA]);
      const bPid = b.processID;
      const competing = b.query(
        `insert into public.timetable_slots
         (school_id,academic_year_id,class_id,weekday,period,subject_id,membership_id,starts_at,ends_at)
         values($1,$2,$3,4,2,$4,$5,'11:30','12:30')`,
        [schoolA, year, classB, subjectB, memberA]);
      const wait = await waitUntilBlocked(bPid);
      assert.equal(wait.wait_event_type, "Lock");
      await a.query("commit");
      await assert.rejects(competing, (error) => error.code === "23505");
      await b.query("rollback");
      const persisted = (await root.query(
        "select count(*)::int n from public.timetable_slots where school_id=$1 and academic_year_id=$2 and weekday=4",
        [schoolA, year])).rows[0].n;
      assert.equal(persisted, 1);
    } finally {
      if (!a.ended) await a.query("rollback").catch(() => undefined);
      if (!b.ended) await b.query("rollback").catch(() => undefined);
      await a.end();
      await b.end();
    }
  });
});
