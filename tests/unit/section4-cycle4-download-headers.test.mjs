/**
 * Section 4, cycle 4 — the download response's own headers.
 *
 * The bucket is private and the route hands the browser a 60-second signed URL. The
 * Content-Disposition and Content-Type on the GET are part of that signature, so they are the
 * app's decision, not the bucket's — but nothing was testing them.
 *
 * Two properties matter:
 *
 *   1. a file name the user typed must not be able to break out of the `filename="..."`
 *      parameter and add headers or a second parameter;
 *   2. a non-ASCII name (a Tanzanian family's name with a diacritic, a name in Swahili with a
 *      CV) must still arrive as the name the user chose — hence the RFC 5987 `filename*`
 *      parameter, which is percent-encoded and therefore cannot carry a quote.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// The sanitising half of presign.ts, reproduced here so the property can be tested without an
// S3 client. If presignDownload's expression changes, this test must be updated with it.
const asciiParam = (fileName) => fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
const disposition = (fileName, inline) =>
  `${inline ? "inline" : "attachment"}; filename="${asciiParam(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;

const HEADER_BREAKERS = [
  'a"; X-Injected: 1; "b.pdf',
  'a\\"; filename="evil.exe',
  "a.pdf\r\nX-Injected: 1",
  "a.pdf\nSet-Cookie: x=1",
  'a.pdf"; filename="evil.html',
  "naïve résumé.pdf",
  "cheque-émentaire.pdf",
  "文件.pdf",
  'weird"name\\with"quotes.pdf',
];

test("D1 no file name can add a header or break out of the quoted parameter", () => {
  for (const name of HEADER_BREAKERS) {
    for (const inline of [false, true]) {
      const d = disposition(name, inline);
      assert.doesNotMatch(d, /[\r\n]/, `a newline survived in ${JSON.stringify(name)}`);
      // The quoted parameter must contain exactly two quotes: its own delimiters. Everything
      // else (a `;`, an `=`, even the literal text "; filename=") is inert inside a quoted
      // string, so the only property that matters is that no quote escapes.
      const quoted = d.slice(0, d.indexOf('"; filename*='));
      const inner = quoted.slice(quoted.indexOf('"') + 1);
      assert.ok(!inner.includes('"'), `a quote escaped the filename parameter for ${JSON.stringify(name)}`);
      // The whole header is one line, and the RFC 5987 parameter is last and percent-encoded.
      assert.equal(d.split("\r").length, 1);
      assert.match(d, /filename\*=UTF-8''[^\s;"]*$/, `the encoded parameter is not the last, encoded value in ${JSON.stringify(name)}`);
    }
  }
});

test("D2 the inline flag only ever produces inline or attachment", () => {
  for (const name of HEADER_BREAKERS) {
    assert.ok(disposition(name, true).startsWith("inline;"));
    assert.ok(disposition(name, false).startsWith("attachment;"));
  }
});

test("D3 a non-ASCII name survives in filename* exactly as chosen", () => {
  for (const name of ["naïve résumé.pdf", "文件.pdf", "cheque-émentaire.pdf"]) {
    const d = disposition(name, false);
    const rfc5987 = d.slice(d.indexOf("filename*=UTF-8''") + "filename*=UTF-8''".length);
    assert.equal(decodeURIComponent(rfc5987), name, "the RFC 5987 name did not round-trip");
  }
});

test("D4 an ASCII name is identical in both parameters", () => {
  const d = disposition("birth-certificate.pdf", false);
  assert.match(d, /filename="birth-certificate\.pdf"/);
  assert.match(d, /filename\*=UTF-8''birth-certificate\.pdf$/);
});

test("D5 a name that is ONLY quotes cannot produce an empty parameter", () => {
  const d = disposition('"""', false);
  assert.match(d, /filename="_+"/, "all-quote name did not degrade to underscores");
  assert.ok(!/filename=""/.test(d), "an empty filename parameter was emitted");
});
