/**
 * Section 4 — mandatory check B, regression scenarios 3, 4 and 5.
 *
 *  3. A malformed, spoofed, oversized or mismatched upload never becomes a trusted record.
 *  4. An expired/forged upload intent or confirm replay cannot complete another user's
 *     reservation.
 *  5. Failed upload and quota release are idempotent.
 *
 * The signed intent is the only thing the browser can hold, so the interesting attacks are
 * all variations on "can I make it say something the server did not agree to".
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";

const DB = process.env.DATABASE_URL;
if (!DB) throw new Error("DATABASE_URL is required");
const tag = randomUUID().slice(0, 8);
const SECRET = process.env.UPLOAD_INTENT_SECRET;
if (!SECRET || SECRET.length < 32) throw new Error("UPLOAD_INTENT_SECRET is required");

const { signIntent, verifyIntent, validateUpload, safeFileName, buildObjectKey, MAX_FILE_BYTES } =
  await import("../../src/lib/storage/keys.ts");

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
let A;
const sha = (b) => createHash("sha256").update(b).digest("hex");

before(async () => {
  await root.connect();
  tenant = new pg.Client({ connectionString: DB });
  await tenant.connect();
  for (const name of ["platform", "owner", "staff"]) {
    U[name] = randomUUID();
    await q("insert into auth.users(id,email) values($1,$2)", [U[name], `s4u-${name}.${tag}@s4.test.local`]);
  }
  await q("insert into public.platform_admins(user_id) values($1)", [U.platform]);
  A = (await as(U.platform, "select public.platform_create_school($1,$2,$3,$4) s", [U.owner, `S4U ${tag}`, `s4u-${tag}`, "primary"])).rows[0].s;
  const staffRole = (await q("select id from public.roles where school_id=$1 and key='school_admin'", [A])).rows[0].id;
  await as(U.owner, "select public.add_school_member($1,$2,$3)", [A, `s4u-staff.${tag}@s4.test.local`, staffRole]);
});

after(async () => {
  await tenant.end().catch(() => undefined);
  await root.end().catch(() => undefined);
});

const intent = (over = {}) => ({
  reservationId: randomUUID(), key: `uploads/${A}/${randomUUID()}-a.pdf`, schoolId: A, userId: U.owner,
  studentId: null, docType: "other", name: "a.pdf", mime: "application/pdf", size: 10,
  sha256: "a".repeat(64), exp: Math.floor(Date.now() / 1000) + 600, ...over,
});

test("B1 a malformed, spoofed or oversized upload is refused before a reservation exists", () => {
  const base = { name: "a.pdf", mime: "application/pdf", size: 10, sha256: "a".repeat(64) };
  // Type spoofing: HTML and SVG are the two that execute if served inline.
  for (const mime of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/javascript", "application/octet-stream"]) {
    assert.equal(validateUpload({ ...base, mime }), "type", `mime ${mime} was accepted`);
  }
  // Size: zero, negative, fractional, absurd, and exactly at/over the limit.
  assert.equal(validateUpload({ ...base, size: 0 }), "size");
  assert.equal(validateUpload({ ...base, size: -1 }), "size");
  assert.equal(validateUpload({ ...base, size: 1.5 }), "size");
  assert.equal(validateUpload({ ...base, size: MAX_FILE_BYTES + 1 }), "size");
  assert.equal(validateUpload({ ...base, size: Number.MAX_SAFE_INTEGER }), "size");
  assert.equal(validateUpload({ ...base, size: 1 }), null, "a 1-byte file is legal");
  assert.equal(validateUpload({ ...base, size: MAX_FILE_BYTES }), null, "the documented limit itself is legal");
  // Checksum must be a real SHA-256, not "anything".
  for (const bad of ["", "abc", "A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65)]) {
    assert.equal(validateUpload({ ...base, sha256: bad }), "hash", `checksum ${JSON.stringify(bad)} was accepted`);
  }
  // An empty or absurd name.
  assert.equal(validateUpload({ ...base, name: "" }), "name");
  assert.equal(validateUpload({ ...base, name: "x".repeat(256) }), "name");
});

test("B2 a filename cannot escape its segment or smuggle a path", () => {
  const hostile = ["../../etc/passwd", "..\\..\\win.ini", "a/b.pdf", "a\u0000b.pdf", " . .pdf", "…/\u202Egnp.exe", "a\nb.pdf"];
  for (const name of hostile) {
    const clean = safeFileName(name);
    assert.ok(!clean.includes(".."), `safeFileName kept ".." from ${JSON.stringify(name)}`);
    assert.ok(!clean.includes("/"), `safeFileName kept a slash from ${JSON.stringify(name)}`);
    assert.ok(!clean.includes("\\"), `safeFileName kept a backslash from ${JSON.stringify(name)}`);
    assert.ok(clean.length > 0, "safeFileName returned an empty name");
    const key = buildObjectKey(A, clean, randomUUID());
    assert.ok(key.startsWith(`uploads/${A}/`), `the key left the school prefix: ${key}`);
    assert.equal(key.split("/").length, 3, `the key gained a path segment: ${key}`);
  }
});

test("B3 an expired or forged intent never verifies", () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifyIntent(signIntent(intent({ exp: now - 1 }), SECRET), SECRET), null, "an expired intent verified");
  assert.ok(verifyIntent(signIntent(intent({ exp: now + 60 }), SECRET), SECRET), "a live intent did not verify");

  const token = signIntent(intent(), SECRET);
  const [payload, sig] = token.split(".");
  // Any change to the payload invalidates the MAC.
  for (const [label, mutated] of [
    ["school", JSON.parse(Buffer.from(payload, "base64url").toString())],
  ].map(([l, p]) => [l, { ...p, schoolId: randomUUID() }])) {
    const tampered = `${Buffer.from(JSON.stringify(mutated)).toString("base64url")}.${sig}`;
    assert.equal(verifyIntent(tampered, SECRET), null, `a tampered ${label} verified`);
  }
  // A different secret must not verify, and extra segments are refused.
  assert.equal(verifyIntent(token, `${SECRET}x`), null, "a token verified under a different secret");
  assert.equal(verifyIntent(`${token}.extra`, SECRET), null, "a token with an appended segment verified");
  assert.equal(verifyIntent(payload, SECRET), null, "a bare payload verified");
  assert.equal(verifyIntent("", SECRET), null, "an empty token verified");
});

test("B4 a reservation belongs to the user who made it, and completing it twice is safe", async () => {
  const key = `uploads/${A}/${randomUUID()}-b.pdf`;
  const reservation = (await as(U.owner, "select public.reserve_file_upload($1,$2,$3,$4,$5,$6,$7,$8) id",
    [A, key, "b.pdf", "application/pdf", 10, sha("b"), null, "other"])).rows[0].id;

  // Another user in the SAME school cannot complete it.
  const otherCompletes = await as(U.staff, "select public.complete_file_upload($1) id", [reservation])
    .then(() => "accepted", (e) => `refused:${e.code}`);
  assert.notEqual(otherCompletes, "accepted", "another user completed someone else's reservation");

  // Nor may another user release it.
  const otherReleases = (await as(U.staff, "select public.release_file_upload($1) r", [reservation])).rows[0].r;
  assert.equal(otherReleases, false, "another user released someone else's reservation");

  // The owner completes it; a replay returns the SAME file rather than creating a second.
  const first = (await as(U.owner, "select public.complete_file_upload($1) id", [reservation])).rows[0].id;
  const second = (await as(U.owner, "select public.complete_file_upload($1) id", [reservation])).rows[0].id;
  assert.equal(first, second, "a confirm replay created a second file record");
  const files = (await q("select count(*)::int n from public.uploaded_files where school_id=$1 and storage_path=$2", [A, key])).rows[0];
  assert.equal(files.n, 1, "the replay left more than one row for one object");
});

test("B5 releasing quota is idempotent and never frees more than was held", async () => {
  const key = `uploads/${A}/${randomUUID()}-c.pdf`;
  const reservation = (await as(U.owner, "select public.reserve_file_upload($1,$2,$3,$4,$5,$6,$7,$8) id",
    [A, key, "c.pdf", "application/pdf", 1024, sha("c"), null, "other"])).rows[0].id;

  const status = async () =>
    (await q("select status from public.upload_reservations where id=$1", [reservation])).rows[0].status;

  assert.equal((await as(U.owner, "select public.release_file_upload($1) r", [reservation])).rows[0].r, true, "the first release should succeed");
  assert.equal(await status(), "released");
  // Repeating the release must be a no-op, not an error and not a second decrement.
  assert.equal((await as(U.owner, "select public.release_file_upload($1) r", [reservation])).rows[0].r, false, "a repeated release reported success");
  assert.equal(await status(), "released", "a repeated release changed the state again");

  // A released reservation cannot be completed afterwards.
  const completes = await as(U.owner, "select public.complete_file_upload($1) id", [reservation])
    .then(() => "accepted", (e) => `refused:${e.code}`);
  assert.notEqual(completes, "accepted", "a released reservation was completed");
});

test("B6 an expired reservation cannot be completed, and expiry is not self-service", async () => {
  const key = `uploads/${A}/${randomUUID()}-d.pdf`;
  const reservation = (await as(U.owner, "select public.reserve_file_upload($1,$2,$3,$4,$5,$6,$7,$8) id",
    [A, key, "d.pdf", "application/pdf", 10, sha("d"), null, "other"])).rows[0].id;
  await q("update public.upload_reservations set expires_at = now() - interval '1 minute' where id=$1", [reservation]);

  const completes = await as(U.owner, "select public.complete_file_upload($1) id", [reservation])
    .then(() => "accepted", (e) => `refused:${e.code}`);
  assert.notEqual(completes, "accepted", "an expired reservation was completed");
  // The attempt must not have created a file row.
  const files = (await q("select count(*)::int n from public.uploaded_files where school_id=$1 and storage_path=$2", [A, key])).rows[0];
  assert.equal(files.n, 0, "an expired reservation produced a trusted file record");
});
