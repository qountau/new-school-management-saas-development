// End-to-end test of the file module (permissions, signed upload receipt, school isolation, delete) against a real
// database and a minimal local S3-compatible HTTP fixture. It exercises the same AWS signing code used for Cloudflare R2.
// Run: npm run test:storage (needs DATABASE_URL, a migrated database, BETTER_AUTH_SECRET and UPLOAD_INTENT_SECRET).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { createS3TestServer } from "./s3-test-server.mjs";

process.env.NODE_ENV="test";
process.env.R2_ENDPOINT = "http://127.0.0.1:4569";
process.env.R2_BUCKET = "test-bucket";
process.env.R2_ACCESS_KEY_ID = "S3RVER";
process.env.R2_SECRET_ACCESS_KEY = "S3RVER";
process.env.BETTER_AUTH_SECRET ||= "t".repeat(40);
// Section 3: uploads are signed with their own key, never the session key.
process.env.UPLOAD_INTENT_SECRET ||= "u".repeat(40);

const { prepareUpload, confirmUpload, downloadUrl, deleteFile, filesOverview } = await import("../../src/dal/files.ts");
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const server = createS3TestServer({ port: 4569, bucket: "test-bucket" });
// Section 3 hardening: a second fixture that models a provider which does NOT return
// x-amz-checksum-sha256 on HEAD. Its only job is to prove that such a provider can no
// longer complete an upload silently.
const checksumless = createS3TestServer({ port: 4570, bucket: "test-bucket", reportChecksum: false });
const tag = randomUUID().slice(0, 8);
let A, B, ownerA, ownerB, staffA;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const ctxOf = (userId, schoolId, perms) => ({ userId, schoolId, perms: new Set(perms), school: {}, settings: {} });
const ALL = ["documents.manage", "documents.view"];
const put = (p, body) => fetch(p.url, { method: "PUT", headers: p.headers, body });
// Read the reserved object key out of a signed intent (used only to assert cleanup).
const intentKey = (token) => JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")).key;
const rejected = (p, re = /./) => assert.rejects(p, (e) => re.test(e.message) || re.test(String(e.digest ?? "")) || re.test(String(e)));

before(async () => {
  await server.run();
  await checksumless.run();
  await c.connect();
  await c.query("update public.system_settings set value = 'on' where key = 'self_service_school_registration'");
  const mk = async (n) => (await c.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`${n}.${tag}@t.local`])).rows[0].id;
  [ownerA, ownerB, staffA] = [await mk("a"), await mk("b"), await mk("s")];
  const reg = async (u, slug) => {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [u]);
    const id = (await c.query("select public.register_school($1,$2,'primary') s", [`School ${slug}`, `${slug}-${tag}`])).rows[0].s;
    await c.query("commit");
    return id;
  };
  A = await reg(ownerA, "alpha"); B = await reg(ownerB, "bravo");
});
after(async () => {
  await c.query("update public.system_settings set value = 'off' where key = 'self_service_school_registration'").catch(() => undefined);
  await c.end(); await server.close(); await checksumless.close();
});

describe("private file storage", () => {
  const body = Buffer.from("%PDF-1.4 certificate of Amina");
  let fileId;
  const input = (over = {}) => ({ studentId: null, docType: "birth_certificate", name: "Cheti.pdf", mime: "application/pdf", size: body.length, sha256: sha(body), ...over });

  test("approved upload is stored, verified and recorded", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    const p = await prepareUpload(ctx, input());
    assert.equal((await put(p, body)).status, 200);
    const confirmations=await Promise.all([confirmUpload(ctx,p.token),confirmUpload(ctx,p.token)]);
    assert.equal(confirmations[0],confirmations[1],"concurrent confirmation is idempotent");fileId=confirmations[0];
    assert.ok(fileId);
    assert.equal(await confirmUpload(ctx, p.token), fileId);                    // confirming again is harmless
    const { list } = await filesOverview(ctx, {});
    assert.ok(list.some((f) => f.id === fileId && f.file_name === "Cheti.pdf"));
  });

  test("owner downloads the exact bytes through a short-lived link", async () => {
    const url = await downloadUrl(ctxOf(ownerA, A, ALL), fileId, false);
    const r = await fetch(url);
    assert.equal(r.status, 200);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(body));
  });

  test("another school cannot download or even learn about the file", async () => {
    assert.equal(await downloadUrl(ctxOf(ownerB, B, ALL), fileId, false), null);
    assert.equal((await filesOverview(ctxOf(ownerB, B, ALL), {})).list.length, 0);
  });

  test("a guardian reaches the linked child's file, and loses it the moment the link is revoked", async () => {
    // Section 4 (S4-02). Before this fix the database AUTHORISED a guardian to read the
    // child's document (uploaded_files_select -> is_guardian_of) while the route demanded
    // documents.view, which the parent role does not hold. The permitted file was therefore
    // undeliverable, and granting that permission would have exposed EVERY student's file.
    const parent = (await c.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`parent.${tag}@t.local`])).rows[0].id;
    const otherParent = (await c.query("insert into auth.users (id,email) values (gen_random_uuid(),$1) returning id", [`parent2.${tag}@t.local`])).rows[0].id;

    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub',$1,true)", [ownerA]);
    const student = (await c.query("insert into public.students (school_id,first_name,last_name,admission_number,gender,date_of_birth) values ($1,'Amina','Juma',$2,'female','2015-03-02') returning id", [A, `ADM-${tag}`])).rows[0].id;
    const guardian = (await c.query("insert into public.guardians (school_id,full_name,email,phone,user_id) values ($1,'Mama Amina',$2,'+255700000001',$3) returning id", [A, `parent.${tag}@t.local`, parent])).rows[0].id;
    await c.query("insert into public.student_guardians (school_id,student_id,guardian_id,relationship,active) values ($1,$2,$3,'mother',true)", [A, student, guardian]);
    // A guardian reaches the portal through a membership carrying the parent role. The role
    // deliberately grants no permissions; the relationship is what authorises the file.
    const parentRole = (await c.query("select id from public.roles where school_id=$1 and key='parent'", [A])).rows[0].id;
    await c.query("select public.add_school_member($1,$2,$3)", [A, `parent.${tag}@t.local`, parentRole]);
    await c.query("select public.add_school_member($1,$2,$3)", [A, `parent2.${tag}@t.local`, parentRole]);
    const studentFile = (await c.query(`insert into public.uploaded_files
        (school_id,student_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
        values ($1,$2,'medical','Amina-medical.pdf','application/pdf',10,$3,$4,$5) returning id`,
      [A, student, "b".repeat(64), `uploads/${A}/${randomUUID()}-amina.pdf`, ownerA])).rows[0].id;
    const unrelatedFile = (await c.query(`insert into public.uploaded_files
        (school_id,student_id,doc_type,file_name,mime_type,size_bytes,sha256,storage_path,uploaded_by)
        values ($1,$2,'medical','Other-child.pdf','application/pdf',10,$3,$4,$5) returning id`,
      [A, null, "c".repeat(64), `uploads/${A}/${randomUUID()}-other.pdf`, ownerA])).rows[0].id;
    await c.query("commit");

    // The parent has NO documents.view — this is the portal's actual configuration.
    const parentCtx = ctxOf(parent, A, []);
    assert.ok(await downloadUrl(parentCtx, studentFile, false), "a guardian cannot open their own child's document");
    // RLS hides this row from the guardian, so the refusal is already two layers deep. The
    // explicit relationship check in canReadFile is the layer that survives someone granting
    // the parent role documents.view, which is exactly the configuration that would expose
    // every student's file. Assert THAT path, not just the RLS one.
    assert.equal(await downloadUrl(parentCtx, unrelatedFile, false), null, "a guardian reached a file not linked to their child");
    // documents.view IS school-wide by design (permission OR relationship), so a holder of
    // it reaching any file in the school is correct, not a leak. Asserted so that nobody
    // "fixes" the route into refusing staff, which would break the office workflow.
    assert.ok(await downloadUrl(ctxOf(ownerA, A, ALL), unrelatedFile, false), "a staff holder of documents.view cannot open a school document");
    assert.equal(await downloadUrl(ctxOf(otherParent, A, []), studentFile, false), null, "an unrelated account reached the child's file");

    // Revocation is immediate — no cached URL, no stale relationship.
    await c.query("update public.student_guardians set active=false where school_id=$1 and student_id=$2", [A, student]);
    assert.equal(await downloadUrl(parentCtx, studentFile, false), null, "the document is still reachable after the guardian link was revoked");


    // A staff member with the permission still works, so the fix did not narrow the staff path.
    assert.ok(await downloadUrl(ctxOf(ownerA, A, ALL), studentFile, false), "staff lost access to a student document");
  });

  test("a receipt is bound to the user who prepared it, and cannot be altered", async () => {
    const p = await prepareUpload(ctxOf(ownerA, A, ALL), input({ name: "Second.pdf" }));
    await put(p, body);
    await rejected(confirmUpload(ctxOf(staffA, A, ALL), p.token), /expired/i);             // different user
    await rejected(confirmUpload(ctxOf(ownerB, B, ALL), p.token), /expired/i);             // different school
    await rejected(confirmUpload(ctxOf(ownerA, A, ALL), p.token.replace(/.$/, "x")), /expired/i); // tampered
  });

  test("confirm fails if nothing was uploaded, and a wrong-size object is removed", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    const none = await prepareUpload(ctx, input({ name: "None.pdf" }));
    await rejected(confirmUpload(ctx, none.token), /did not finish/);
    const liar = await prepareUpload(ctx, input({ name: "Liar.pdf", size: 5000 })); // claims 5000 bytes, uploads fewer
    await put(liar, body);
    await rejected(confirmUpload(ctx, liar.token), /did not match/);
    await rejected(confirmUpload(ctx, liar.token), /did not finish/);               // the bad object was deleted
  });

  test("type, size, student and permission rules", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    await rejected(prepareUpload(ctx, input({ mime: "text/html" })), /Unsupported file type/);
    await rejected(prepareUpload(ctx, input({ mime: "image/svg+xml" })), /Unsupported file type/);
    await rejected(prepareUpload(ctx, input({ size: 11 * 1024 * 1024 })), /File must be/);
    await rejected(prepareUpload(ctx, input({ studentId: randomUUID() })), /Student not found/);
    await rejected(prepareUpload(ctxOf(staffA, A, ["documents.view"]), input()));     // view-only users cannot upload (redirect)
    // Section 4 (S4-02): a caller with no permission and no relationship is refused by
    // returning null (404) rather than by redirecting — the route turns that into 404 so a
    // probe cannot tell "no such file" from "not yours".
    assert.equal(await downloadUrl(ctxOf(staffA, A, []), fileId, false), null);
  });

  test("failed deletion is durably queued and a retry completes without duplicate effects",async()=>{const ctx=ctxOf(ownerA,A,ALL);const p=await prepareUpload(ctx,input({name:"Retry.pdf"}));assert.equal((await put(p,body)).status,200);const id=await confirmUpload(ctx,p.token);server.failNextDelete(10);assert.equal(await deleteFile(ctx,id),false);server.resetDeleteFailures();const failed=(await c.query("select deletion_status,deletion_attempts from public.uploaded_files where id=$1",[id])).rows[0];assert.deepEqual(failed,{deletion_status:"failed",deletion_attempts:1});assert.equal(await deleteFile(ctx,id),true);const done=(await c.query("select deletion_status,deletion_attempts from public.uploaded_files where id=$1",[id])).rows[0];assert.deepEqual(done,{deletion_status:"deleted",deletion_attempts:2});assert.equal(await deleteFile(ctx,id),false);});

  test("delete removes the record and the stored object", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    const url = await downloadUrl(ctx, fileId, false);
    assert.equal(await deleteFile(ctx, fileId), true);
    assert.equal(await downloadUrl(ctx, fileId, false), null);
    assert.notEqual((await fetch(url)).status, 200);                                  // object itself is gone
    assert.equal(await deleteFile(ctxOf(ownerB, B, ALL), fileId), false);
  });

  test("hardening: a provider that returns no checksum still completes, and the gap is logged", async () => {
    // Cloudflare R2 does not return ChecksumSHA256 on HeadObject (owner-measured
    // 2026-12-03). A hard requirement there would break every real upload, so an
    // absent digest is accepted — but it must never be accepted SILENTLY, which was
    // the original Section 3 defect. Both halves are asserted here.
    const ctx = ctxOf(ownerA, A, ALL);
    const p = await prepareUpload(ctx, input({ name: "NoDigest.pdf" }));
    const target = p.url.replace("127.0.0.1:4569", "127.0.0.1:4570");
    assert.equal((await fetch(target, { method: "PUT", headers: p.headers, body })).status, 200);

    const saved = process.env.R2_ENDPOINT;
    process.env.R2_ENDPOINT = "http://127.0.0.1:4570";
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args); };
    let fileId;
    try {
      fileId = await confirmUpload(ctx, p.token);          // must SUCCEED
    } finally {
      console.warn = originalWarn;
      process.env.R2_ENDPOINT = saved;
    }
    assert.match(fileId, /^[0-9a-f-]{36}$/, "the upload is recorded");
    const logged = warnings.filter(([msg]) => String(msg).includes("without a provider checksum"));
    assert.equal(logged.length, 1, "the skipped read-back verification is logged exactly once");
    const detail = logged[0][1] ?? {};
    assert.equal(detail.reason, "checksum-not-returned-on-head");
    // the log must not become a new way to leak storage identifiers
    const line = JSON.stringify(warnings);
    assert.equal(line.includes(intentKey(p.token)), false, "the object key must not be logged");
    assert.equal(line.includes(sha(body)), false, "the digest must not be logged");
    assert.equal(line.includes(A), false, "the school id must not be logged");
    // and the record really exists
    const rows = (await c.query("select count(*)::int n from public.uploaded_files where id=$1", [fileId])).rows[0];
    assert.equal(rows.n, 1);
  });

  test("hardening: a stored object whose digest differs from the approved one is removed", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    const p = await prepareUpload(ctx, input({ name: "Swapped.pdf" }));
    // Same length, different bytes, with a digest header that does not match the approval.
    const swapped = Buffer.from("%PDF-1.4 certificate of Zayna");
    assert.equal(swapped.length, body.length, "the only difference the old code could not see is the digest");
    const res = await fetch(p.url, {
      method: "PUT",
      headers: { ...p.headers, "x-amz-checksum-sha256": Buffer.from(sha(swapped), "hex").toString("base64") },
      body: swapped,
    });
    assert.equal(res.status, 200);
    await rejected(confirmUpload(ctx, p.token), /did not match/);
    await rejected(confirmUpload(ctx, p.token), /did not finish/);          // removed, reservation released
  });

  test("hardening: without UPLOAD_INTENT_SECRET uploads are refused, not signed with the session key", async () => {
    const ctx = ctxOf(ownerA, A, ALL);
    const saved = process.env.UPLOAD_INTENT_SECRET;
    delete process.env.UPLOAD_INTENT_SECRET;
    try {
      await rejected(prepareUpload(ctx, input({ name: "NoKey.pdf" })), /not configured/);
    } finally {
      process.env.UPLOAD_INTENT_SECRET = saved;
    }
    assert.ok(saved && saved.length >= 32);
  });

  test("when storage is not configured, uploads are refused (nothing is silently lost)", async () => {
    const saved = process.env.R2_BUCKET;
    delete process.env.R2_BUCKET;
    await rejected(prepareUpload(ctxOf(ownerA, A, ALL), input()), /not configured/);
    process.env.R2_BUCKET = saved;
  });
});
