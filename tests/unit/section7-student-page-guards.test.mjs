/**
 * MEASURED (browser acceptance, CI run 48154383040): a teacher opening a pupil's profile got the
 * crash boundary — "This page could not be loaded / Something went wrong" — and the server logged
 * "⨯ Error: Forbidden". The pupil profile called `studentGuardians()` and `studentDocuments()`
 * unconditionally; both enforce a permission this role does not hold, and both DENY by throwing
 * (`student-authorization.ts`), not by redirecting like every other DAL. A page that renders for
 * a role must not ask a question whose only answer is an exception.
 *
 * This test pins the rule at the source: a reader that throws must be guarded by the permission
 * it actually enforces, and a tab must not be offered to a caller the reader will refuse.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const page = readFileSync("src/app/(app)/students/[id]/page.tsx", "utf8");
/** Code only: a comment naming a permission is not a guard. */
const code = page
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

test("S7-1 the pupil profile guards every reader that throws", () => {
  // Each entry: the reader call, and the permission its DAL enforces.
  const readers = [
    ["studentGuardians(", "guardians.manage"],
    ["studentDocuments(", "documents.view"],
    ["filesForStudent(", "documents.view"],
  ];
  for (const [call, permission] of readers) {
    assert.ok(code.includes(call), `${call} is no longer called; update this test deliberately`);
    assert.ok(
      code.includes(`can(ctx, "${permission}")`),
      `${call}throws without ${permission}, but the page never asks for ${permission}`,
    );
  }
});

test("S7-2 the pupil profile does not offer a tab the reader will refuse", () => {
  // The tab list decides what the UI advertises; it must use the same permission as the reader.
  const guardiansTab = /guardians:\s*(can\(ctx,\s*"[^"]+"\))/.exec(code);
  assert.ok(guardiansTab, "the guardians tab entry was removed");
  assert.match(
    guardiansTab[1],
    /guardians\.manage/,
    "the guardians tab is offered on a permission its own reader does not accept",
  );
});

test("S7-3 a throwing reader is not called before the guard, in the same function", () => {
  // A guard is worthless if the call sits above it. Both readers must appear AFTER their guard.
  for (const [call, permission] of [["studentGuardians(", "guardians.manage"], ["studentDocuments(", "documents.view"]]) {
    const guardAt = code.indexOf(`can(ctx, "${permission}")`);
    const callAt = code.indexOf(call);
    assert.ok(guardAt >= 0 && callAt > guardAt, `${call} is called before its ${permission} guard`);
  }
});
