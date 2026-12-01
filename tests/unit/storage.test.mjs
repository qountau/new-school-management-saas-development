import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildObjectKey, isKeyForSchool, safeFileName, sha256HexToBase64, signIntent, validateUpload, verifyIntent } from "../../src/lib/storage/keys.ts";
import { makeClient, presignDownload, presignUpload } from "../../src/lib/storage/presign.ts";

const SCHOOL = "11111111-1111-4111-8111-111111111111";
const SECRET = "x".repeat(40);
const hex = createHash("sha256").update("hello").digest("hex");

test("file names are sanitised and keys are always inside the school's folder", () => {
  const evil = safeFileName("../../etc/passwd");
  assert.ok(!evil.includes("/") && !evil.includes("..") && !evil.startsWith("."), evil);
  assert.equal(safeFileName("Cheti cha kuzaliwa (Amina).pdf"), "Cheti cha kuzaliwa _Amina_.pdf");
  assert.equal(safeFileName("   "), "file");
  assert.equal(safeFileName("a".repeat(300)).length, 120);
  const key = buildObjectKey(SCHOOL, "../x.pdf", "abc");
  assert.equal(key, `uploads/${SCHOOL}/abc-_x.pdf`);
  assert.ok(isKeyForSchool(key, SCHOOL));
  assert.ok(!isKeyForSchool(key, "22222222-2222-4222-8222-222222222222"));
  assert.ok(!isKeyForSchool(`uploads/${SCHOOL}/../other/x.pdf`, SCHOOL));
});

test("upload validation: type, size, hash", () => {
  const ok = { name: "a.pdf", mime: "application/pdf", size: 1000, sha256: hex };
  assert.equal(validateUpload(ok), null);
  assert.equal(validateUpload({ ...ok, mime: "text/html" }), "type");
  assert.equal(validateUpload({ ...ok, mime: "image/svg+xml" }), "type");
  assert.equal(validateUpload({ ...ok, size: 0 }), "size");
  assert.equal(validateUpload({ ...ok, size: 10 * 1024 * 1024 + 1 }), "size");
  assert.equal(validateUpload({ ...ok, sha256: "abc" }), "hash");
});

const intent = (over = {}) => ({ key: `uploads/${SCHOOL}/k-a.pdf`, schoolId: SCHOOL, userId: "u1", studentId: null, docType: "other", name: "a.pdf", mime: "application/pdf", size: 5, sha256: hex, exp: 2000, ...over });

test("upload intent: tampering, wrong secret and expiry are all rejected", () => {
  const token = signIntent(intent(), SECRET);
  assert.deepEqual(verifyIntent(token, SECRET, 1000)?.size, 5);
  assert.equal(verifyIntent(token, "y".repeat(40), 1000), null);           // wrong secret
  assert.equal(verifyIntent(token, SECRET, 2001), null);                    // expired
  const [payload, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify(intent({ size: 9_999_999 }))).toString("base64url");
  assert.equal(verifyIntent(`${forged}.${sig}`, SECRET, 1000), null);       // changed size, old signature
  assert.equal(verifyIntent(`${payload}.${sig}.extra`, SECRET, 1000), null);
  assert.equal(verifyIntent("garbage", SECRET, 1000), null);
});

test("presigned upload URL binds type, length and SHA-256 and expires quickly", async () => {
  const cfg = { endpoint: "https://acct123.r2.cloudflarestorage.com", bucket: "shuledesk-files", accessKeyId: "AKIATEST", secretAccessKey: "secret" };
  const client = makeClient(cfg);
  const key = `uploads/${SCHOOL}/k-a.pdf`;
  const { url, headers } = await presignUpload(client, cfg, { key, mime: "application/pdf", size: 1234, sha256: hex });
  const u = new URL(url);
  assert.equal(u.host, "acct123.r2.cloudflarestorage.com");               // path-style: one predictable host
  assert.equal(u.pathname, `/shuledesk-files/${key}`);
  assert.equal(u.searchParams.get("X-Amz-Expires"), "300");
  assert.match(u.searchParams.get("X-Amz-Signature"), /^[a-f0-9]{64}$/);
  const signed = u.searchParams.get("X-Amz-SignedHeaders").split(";");
  for (const h of ["host", "content-type", "content-length", "x-amz-checksum-sha256"]) assert.ok(signed.includes(h), `${h} must be signed, got ${signed}`);
  assert.equal(headers["x-amz-checksum-sha256"], sha256HexToBase64(hex));
  assert.equal(headers["Content-Type"], "application/pdf");
  assert.ok(!u.search.includes("secret"));                                 // the secret never appears in the URL
});

test("presigned download URL is short-lived and forces a safe filename", async () => {
  const cfg = { endpoint: "https://acct123.r2.cloudflarestorage.com", bucket: "b", accessKeyId: "AKIATEST", secretAccessKey: "secret" };
  const url = new URL(await presignDownload(makeClient(cfg), cfg, { key: `uploads/${SCHOOL}/k-a.pdf`, fileName: 'Cheti "Amina".pdf', mime: "application/pdf", inline: false }));
  assert.equal(url.searchParams.get("X-Amz-Expires"), "60");
  const d = url.searchParams.get("response-content-disposition");
  assert.match(d, /^attachment; filename="Cheti _Amina_\.pdf"/);
  assert.equal(url.searchParams.get("response-content-type"), "application/pdf");
});
