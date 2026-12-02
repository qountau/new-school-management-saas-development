import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findCleanupCandidates, parseGraceHours } from "../../src/lib/storage/cleanup-core.ts";
import { listObjects } from "../../src/lib/storage/presign.ts";

describe("R2 cleanup safety", () => {
  test("grace period is bounded and defaults to the safe minimum", () => {
    assert.equal(parseGraceHours(null), 24);
    assert.equal(parseGraceHours("24"), 24);
    assert.equal(parseGraceHours("720"), 720);
    for (const invalid of ["0", "23", "721", "-1", "24.5", "abc"]) assert.equal(parseGraceHours(invalid), null);
  });

  test("only old, unreferenced uploads are candidates", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const old = new Date(now - 25 * 60 * 60 * 1000);
    const recent = new Date(now - 23 * 60 * 60 * 1000);
    const objects = [
      { key: "uploads/school/orphan.pdf", size: 1, lastModified: old },
      { key: "uploads/school/referenced.pdf", size: 1, lastModified: old },
      { key: "uploads/school/recent.pdf", size: 1, lastModified: recent },
      { key: "other/never-delete.pdf", size: 1, lastModified: old },
      { key: "uploads/../unsafe", size: 1, lastModified: old },
    ];
    const candidates = findCleanupCandidates(objects, new Set(["uploads/school/referenced.pdf"]), 24, now);
    assert.deepEqual(candidates.map((x) => x.key), ["uploads/school/orphan.pdf"]);
  });

  test("ListObjectsV2 follows continuation tokens until every page is read", async () => {
    const calls = [];
    const client = {
      async send(command) {
        calls.push(command.input.ContinuationToken ?? null);
        return calls.length === 1
          ? { IsTruncated: true, NextContinuationToken: "page-2", Contents: [{ Key: "uploads/a", Size: 1, LastModified: new Date(1) }] }
          : { IsTruncated: false, Contents: [{ Key: "uploads/b", Size: 2, LastModified: new Date(2) }] };
      },
    };
    const objects = await listObjects(client, { bucket: "test", endpoint: "http://test", accessKeyId: "x", secretAccessKey: "y" }, "uploads/");
    assert.deepEqual(calls, [null, "page-2"]);
    assert.deepEqual(objects.map((x) => x.key), ["uploads/a", "uploads/b"]);
  });
});
