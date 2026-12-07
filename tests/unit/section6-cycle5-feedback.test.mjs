/**
 * Section 6, cycle 5 — findings S6-08 (untranslated t() calls) and S6-09 (a dead parallel
 * ActionState that the shared form was typed against).
 *
 * S6-08: `t()` in src/lib/i18n/index.ts falls back to the raw input when a key is missing, which
 * makes a wrong call invisible — it renders, in English, to a Swahili user. MEASURED: `t("Something
 * went wrong")` and two more sentences in src/app/error.tsx, plus three in src/app/not-found.tsx.
 * A user hitting an error in Swahili got the English crash screen, the one screen they see when
 * something is already wrong.
 *
 * S6-09: there were TWO ActionState types. src/lib/action-types.ts is used by 26 modules and is
 * the shape every action actually returns: { ok, messageKey, errors, ts }. src/lib/action.ts
 * declared a different one — { ok, message, error, redirectTo, nonce } — that nothing produced, and
 * action-form.tsx was typed against it while every action passed it the other. It compiled because
 * both shapes are structurally compatible at the call site. The form read `state.message` and
 * `state.error`, neither of which a real action sets, so the success toast fell back to an English
 * literal and the failure banner never rendered for a field-error result.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const { en } = await import("../../src/lib/i18n/en.ts");
const { sw } = await import("../../src/lib/i18n/sw.ts");

const files = [];
(function walk(d) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(p)) files.push(p);
  }
})("src");

test("S6C5-1 no t() call passes a literal sentence as its key", () => {
  // A key that exists is fine; a sentence is not a key. This looks only at calls whose argument is
  // a literal WITH SPACES — the signature of prose mistakenly passed as a key.
  const problems = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bt\(\s*"([^"]*\s[^"]*)"\s*\)/g)) {
      problems.push(`${file}: t("${m[1]}")`);
    }
  }
  assert.deepEqual(problems, [], `\n  ${problems.join("\n  ")}`);
});

test("S6C5-2 every literal t() key resolves in the main dictionary", () => {
  // The payments surface has its own dictionary (makePaymentsT) and is excluded by file.
  const PAYMENTS = /src\/(app\/pay|app\/\(app\)\/finance\/payments\/online|app\/\(app\)\/settings\/payments|components\/payments)/;
  const problems = [];
  for (const file of files) {
    if (PAYMENTS.test(file)) continue;
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bt\(\s*"([^"]+)"\s*\)/g)) {
      const key = m[1];
      if (!(key in en)) problems.push(`${file}: ${key}`);
    }
  }
  assert.deepEqual(problems, [], `\n  keys that render as themselves: \n  ${problems.join("\n  ")}`);
});

test("S6C5-3 the crash and not-found screens are translated", () => {
  for (const key of ["err.crashTitle", "err.crashBody", "err.tryAgain", "nf.title", "nf.body", "nf.back"]) {
    assert.ok(en[key], `${key} missing from English`);
    assert.ok(sw[key], `${key} missing from Swahili`);
    assert.notEqual(sw[key], en[key], `${key} is still English in the Swahili dictionary`);
  }
  const errorSrc = readFileSync("src/app/error.tsx", "utf8");
  assert.ok(!/Something went wrong/.test(errorSrc), "error.tsx still contains the literal");
});

test("S6C5-4 there is exactly one ActionState type", () => {
  const decls = files.filter((f) => /export type ActionState\b/.test(readFileSync(f, "utf8")));
  assert.deepEqual(decls, ["src/lib/action-types.ts"], `ActionState is declared in ${decls.join(", ")}`);
});

test("S6C5-5 the form reads the fields an action actually returns", () => {
  const src = readFileSync("src/components/ui/action-form.tsx", "utf8");
  assert.match(src, /from "@\/lib\/action-types"/,
    "the form is typed against an ActionState no action returns");
  // Both feedback paths — the success toast and the failure toast — must go through a key.
  // Asserting only that `state.messageKey` appears somewhere is not enough: the summary banner
  // reads it too, so a regression in either toast would still pass. Anchor on the push calls.
  const success = /toast\.push\(\s*"success"[^;]*;/.exec(src);
  const failure = /toast\.push\(\s*"error"[^;]*;/.exec(src);
  assert.ok(success, "no success toast call found");
  assert.ok(failure, "no failure toast call found");
  assert.match(success[0], /messageKey/, "the success toast does not use the action's message key");
  assert.match(failure[0], /err\.generic|messageKey/, "the failure toast is not a translated message");
  assert.ok(!/state\.message\s+as\s+string/.test(src),
    "the form casts a raw message string instead of translating a key");
  assert.ok(!/state\.nonce/.test(src), "the form keys on a nonce no action sets");
  assert.ok(!/state\.redirectTo/.test(src), "the form branches on a field no action returns");
});

test("S6C5-6 a failure always says something", () => {
  // Field errors are attached to fields; the banner and the toast must still tell a screen-reader
  // user that the submit failed.
  const src = readFileSync("src/components/ui/action-form.tsx", "utf8");
  assert.match(src, /err\.fixFields/, "a field-error result produces no summary");
  assert.match(src, /err\.generic/, "an unexplained failure produces no toast");
  assert.match(src, /role="alert"/, "the failure banner is not announced");
});
