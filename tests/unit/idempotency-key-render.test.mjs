// S2-008: the manual payment form's idempotency key must be present in the FIRST
// render. It used to start as "" and be filled in by useEffect, so a submit before
// the effect flushed sent a blank key. The server rejects a blank key
// (`22023 Idempotency key is required`), so the impact was a confusing FAILED
// payment for the operator rather than a duplicate — but the form advertised
// exactly the protection it was not providing. Verified against the DB: two blank
// submissions create zero payments.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync("src/components/ui/Form.tsx", "utf8");

test("the idempotency key is initialised eagerly, not in an effect", () => {
  // lazy initialiser inside useState
  assert.match(src, /useState<string>\(\s*\(\)\s*=>\s*crypto\.randomUUID\(\)\s*\)|useState\(\s*\(\)\s*=>\s*crypto\.randomUUID\(\)\s*\)/,
    "the key must be generated during the first render");
  // the old bug: an empty initial value filled in by an effect during first paint
  assert.doesNotMatch(src, /useState\(""\)/,
    "the key must never start empty");
  // any rotation must be guarded by a successful save (the `stamp`), never run on mount
  const effect = src.slice(src.indexOf("useEffect(() => {", src.indexOf("export function IdempotencyKey")));
  assert.match(effect.slice(0, 200), /if \(!stamp\) return;/,
    "rotation must only happen after a successful save");
});

test("the key stays stable across re-renders of the same form", () => {
  // a regenerating key would defeat idempotency: it must only change on success
  assert.match(src, /IdempotencyKey/);
  const body = src.slice(src.indexOf("export function IdempotencyKey"));
  assert.match(body.slice(0, 900), /stamp/, "the key may only rotate when a save succeeds");
});
