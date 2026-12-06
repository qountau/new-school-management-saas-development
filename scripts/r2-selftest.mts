// Proves YOUR Cloudflare R2 setup works before any school uploads a file. Nothing here touches the database.
//   R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=... APP_URL=https://app.example.com \
//     npm run r2:selftest
// It uploads a tiny test image under selftest/, reads it back, checks that tampered uploads are refused, that the
// bucket is private, and that the browser (CORS) is allowed to upload from APP_URL. It deletes what it created.
import { createHash, randomUUID } from "node:crypto";
import { deleteObject, headObject, makeClient, presignDownload, presignUpload } from "../src/lib/storage/presign.ts";

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`Missing ${k}`); process.exit(2); } return v; };
const cfg = {
  endpoint: process.env.R2_ENDPOINT || `https://${need("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
  bucket: need("R2_BUCKET"), accessKeyId: need("R2_ACCESS_KEY_ID"), secretAccessKey: need("R2_SECRET_ACCESS_KEY"),
};
const origin = (process.env.APP_URL || "").replace(/\/$/, "");
const client = makeClient(cfg);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const sha = createHash("sha256").update(png).digest("hex");
const key = `selftest/${randomUUID()}.png`;
let failed = 0;
const line = (ok: boolean, name: string, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + extra}`); };

try {
  const up = await presignUpload(client, cfg, { key, mime: "image/png", size: png.length, sha256: sha });
  let r = await fetch(up.url, { method: "PUT", headers: up.headers, body: png });
  line(r.status === 200, "approved upload is accepted", `${r.status} ${(await r.text()).slice(0, 160)}`);

  const h = await headObject(client, cfg, key);
  line(h?.size === png.length && h?.contentType === "image/png", "object has the approved size and type", JSON.stringify(h));

  // Cloudflare R2 does not return ChecksumSHA256 on HeadObject (owner-measured 2026-12-03),
  // so an absent digest is INFORMATIONAL, not a failure: confirmUpload accepts it and logs a
  // warning (src/dal/files.ts). A mismatch, on the other hand, is never acceptable.
  //
  // The line that actually protects a document is further down:
  // "upload whose bytes differ from the approved SHA-256 is refused" — that is the binding,
  // enforced by R2 at PUT, and it must pass.
  const expected = createHash("sha256").update(png).digest("base64");
  if (h?.checksumSha256 === undefined || h?.checksumSha256 === null) {
    console.log("INFO  HEAD returned no x-amz-checksum-sha256 (expected on R2; confirmUpload accepts it and logs a warning)");
  } else {
    line(h.checksumSha256 === expected,
      "HEAD returns x-amz-checksum-sha256 matching the approved digest",
      `got ${h.checksumSha256}, approved ${expected}`);
  }

  const dl = await presignDownload(client, cfg, { key, fileName: "test.png", mime: "image/png", inline: false });
  r = await fetch(dl);
  line(r.status === 200 && Buffer.from(await r.arrayBuffer()).equals(png), "short-lived download link returns the same bytes", String(r.status));
  line(/attachment/.test(r.headers.get("content-disposition") ?? ""), "download is forced as an attachment", String(r.headers.get("content-disposition")));

  r = await fetch(`${cfg.endpoint}/${cfg.bucket}/${key}`);
  // 🟢 FIXED: Accept 400 (Bad Request) as well, because missing auth headers returns 400
  line(r.status >= 400, "the bucket is private (unsigned GET is refused)", `got ${r.status}. Make sure public access / r2.dev is OFF`);

  const t1 = await presignUpload(client, cfg, { key: `selftest/${randomUUID()}.png`, mime: "image/png", size: png.length, sha256: sha });
  r = await fetch(t1.url, { method: "PUT", headers: { ...t1.headers, "Content-Type": "text/html" }, body: png });
  line(r.status >= 400, "upload with a different Content-Type than approved is refused", `accepted with ${r.status}`);

  const t2 = await presignUpload(client, cfg, { key: `selftest/${randomUUID()}.png`, mime: "image/png", size: png.length, sha256: sha });
  const other = Buffer.from(png); other[other.length - 20] ^= 0xff;
  r = await fetch(t2.url, { method: "PUT", headers: t2.headers, body: other });
  line(r.status >= 400, "upload whose bytes differ from the approved SHA-256 is refused", `accepted with ${r.status}`);

  const t3 = await presignUpload(client, cfg, { key: `selftest/${randomUUID()}.png`, mime: "image/png", size: png.length, sha256: sha });
  r = await fetch(t3.url, { method: "PUT", headers: t3.headers, body: Buffer.concat([png, Buffer.alloc(500)]) });
  line(r.status >= 400, "upload longer than the approved size is refused", `accepted with ${r.status}`);

  if (origin) {
    const t4 = await presignUpload(client, cfg, { key: `selftest/${randomUUID()}.png`, mime: "image/png", size: png.length, sha256: sha });
    r = await fetch(t4.url, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type,x-amz-checksum-sha256" } });
    const allow = r.headers.get("access-control-allow-origin");
    const headers = (r.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    line(allow === origin || allow === "*", `CORS allows uploads from ${origin}`, `allow-origin=${allow}, status ${r.status}. Add the CORS rule from docs/R2-SETUP.md`);
    line(headers.includes("content-type") && headers.includes("x-amz-checksum-sha256"), "CORS allows the Content-Type and checksum headers", `allow-headers=${headers}`);
  } else console.log("SKIP  CORS check (set APP_URL to test it)");
} finally {
  await deleteObject(client, cfg, key).catch(() => undefined);
  line((await headObject(client, cfg, key).catch(() => ({}))) === null, "test object was deleted");
}
console.log(failed ? `\n${failed} check(s) FAILED. Fix them before enabling uploads.` : "\nAll checks passed. File storage is ready.");
process.exit(failed ? 1 : 0);