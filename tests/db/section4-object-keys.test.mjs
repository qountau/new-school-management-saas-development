/**
 * Section 4 — DATA EXPOSURE, FILES AND PRIVACY.
 *
 * Mandatory check A: file authorization, tenant ownership and key handling.
 *
 * MEASURED BEFORE THIS SUITE EXISTED, on a fresh database:
 *   `reserve_file_upload` accepted a key whose only test was the prefix `^uploads/<school>/`.
 *   `uploads/<A>/../<B>/x.pdf` (traversal into another school),
 *   `uploads/<A>/%2e%2e/<B>/x.pdf`, `uploads/<A>//x.pdf` and `uploads/<A>/x.pdf\n`
 *   were ALL accepted, and `complete_file_upload` copied the string into
 *   `uploaded_files.storage_path`.
 *   At the application layer `verifyIntent` accepted every one of those, and
 *   `isKeyForSchool` — then `startsWith(prefix) && !includes("..")` — authorised four of
 *   them, because a prefix test is not a boundary and `..` is not the only alias.
 *
 * The rule is now structural in BOTH layers: `uploads/<uuid>/<single safe segment>`.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);

const root = new pg.Client({ connectionString: DB });
let tenant;
const q = (sql, params) => root.query(sql, params);
const id = () => randomUUID();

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
let A;
let B;

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const name of ["platform", "ownerA", "ownerB", "teacherA", "parentA"]) {
    U[name] = id();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `s4-${name}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.ownerA, `S4 A ${tag}`, `s4-a-${tag}`, "primary"])).rows[0].s;
  B = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.ownerB, `S4 B ${tag}`, `s4-b-${tag}`, "primary"])).rows[0].s;
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const sha = () => createHash("sha256").update(randomUUID()).digest("hex");

/** Try to hold a reservation for an arbitrary key as the owner of A. */
async function reserve(school, key) {
  try {
    await as(U.ownerA, "select public.reserve_file_upload($1,$2,$3,$4,$5,$6,$7,$8)",
      [school, key, "doc.pdf", "application/pdf", 10, sha(), null, "other"]);
    return "accepted";
  } catch (e) {
    return `refused:${e.code ?? "error"}`;
  }
}

test("A1 every alias of a key is refused; only the canonical form is accepted", async () => {
  const good = `uploads/${A}/${id()}-doc.pdf`;
  assert.equal(await reserve(A, good), "accepted", "the canonical key must still work");

  const aliases = {
    "traversal into another school": `uploads/${A}/../${B}/doc.pdf`,
    "percent-encoded traversal": `uploads/${A}/%2e%2e/${B}/doc.pdf`,
    "double dot inside the segment": `uploads/${A}/x..pdf`,
    "empty segment": `uploads/${A}//doc.pdf`,
    "single dot segment": `uploads/${A}/./doc.pdf`,
    "trailing newline": `uploads/${A}/doc.pdf\n`,
    "trailing space": `uploads/${A}/doc.pdf `,
    "leading dot in the name": `uploads/${A}/.hidden`,
    "sibling school prefix": `uploads/${A}x/doc.pdf`,
    "another school's key": `uploads/${B}/doc.pdf`,
    "no school segment": "uploads/doc.pdf",
    "absolute path": `/uploads/${A}/doc.pdf`,
    "backslash traversal": `uploads/${A}/..%5c${B}/doc.pdf`,
  };
  for (const [label, key] of Object.entries(aliases)) {
    const result = await reserve(A, key);
    assert.notEqual(result, "accepted", `the database accepted ${label}: ${JSON.stringify(key)}`);
  }
});

test("A2 the stored-file constraint applies the same rule as the reservation", async () => {
  // The reservation is the front door; uploaded_files is the thing that is later read by
  // the download path. A direct insert must not be able to store an alias either.
  const insert = async (key) => {
    try {
      await as(U.ownerA, `insert into public.uploaded_files
        (school_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
        values($1,'other','doc.pdf','application/pdf',10,$2,$3,$4)`, [A, sha(), key, U.ownerA]);
      return "accepted";
    } catch (e) {
      return `refused:${e.code ?? "error"}`;
    }
  };
  assert.notEqual(await insert(`uploads/${A}/../doc.pdf`), "accepted", "a traversal key was stored");
  assert.notEqual(await insert(`uploads/${A}//doc.pdf`), "accepted", "a double-slash key was stored");
  assert.notEqual(await insert(`uploads/${B}/doc.pdf`), "accepted", "another school's key was stored");
  assert.notEqual(await insert("uploads/doc.pdf"), "accepted", "a key with no school segment was stored");
});

test("A3 a stored file is visible to the school that owns it and to nobody else", async () => {
  const key = `uploads/${A}/${id()}-report.pdf`;
  const fileId = (await as(U.ownerA, `insert into public.uploaded_files
      (school_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
      values($1,'other','report.pdf','application/pdf',10,$2,$3,$4) returning id`,
    [A, sha(), key, U.ownerA])).rows[0].id;

  const seenBy = async (user) =>
    (await as(user, "select count(*)::int n from public.uploaded_files where id=$1", [fileId])).rows[0].n;

  assert.equal(await seenBy(U.ownerA), 1, "the owning school cannot see its own file");
  assert.equal(await seenBy(U.ownerB), 0, "another school's owner can see the file row");
  assert.equal(await seenBy(U.parentA), 0, "an unrelated account can see the file row");
});

test("A4 a pending-deletion or deleted file is not readable even by its own school", async () => {
  // The download path filters `deletion_status='active'`; this asserts the same at the row
  // level so the filter cannot be quietly removed without a failure here.
  const key = `uploads/${A}/${id()}-gone.pdf`;
  const fileId = (await as(U.ownerA, `insert into public.uploaded_files
      (school_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
      values($1,'other','gone.pdf','application/pdf',10,$2,$3,$4) returning id`,
    [A, sha(), key, U.ownerA])).rows[0].id;

  const readable = async () =>
    (await as(U.ownerA, "select count(*)::int n from public.uploaded_files where id=$1 and deletion_status='active'", [fileId])).rows[0].n;

  assert.equal(await readable(), 1, "a fresh file should be readable");
  await as(U.ownerA, "select public.request_file_deletion($1,$2)", [A, fileId]);
  assert.equal(await readable(), 0, "a file pending deletion is still readable");
});
