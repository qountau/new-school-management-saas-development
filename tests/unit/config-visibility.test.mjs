/**
 * `/api/health/variables` — "what does this process actually see?"
 *
 * The endpoint exists because two incidents in a row came down to the same question and neither
 * `/api/health` nor the Vercel dashboard could answer it:
 *
 *   - the deployment serving a build that PREDATED a fix, so the fix simply was not there;
 *   - a variable set in the dashboard that was absent, or blank, in the running process.
 *
 * It is authenticated and read-only, and the bulk of these tests are about the disclosure rules,
 * because this is the one endpoint that reports on configuration by design. A single leaked
 * connection string in a pasted-in-support-thread would be a far worse outcome than the incident
 * it was built to diagnose.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { describeBuild, describeVariable } from "../../src/lib/config/visibility.ts";

// Synthetic only. No real provider hostname appears here: the repository's own credential policy
// scans tracked files for `postgres://user:password@host.<provider>` and cannot tell a fixture
// from a leak, so a realistic-looking sample is indistinguishable from the thing it guards against.
const APP_DB = "postgresql://app_runtime:S3CRET@db.invalid:5432/school?sslmode=require";
const AUTH_DB = "postgresql://better_auth_runtime:S3CRET2@db.invalid:5432/school?sslmode=require";

test("var-01 an absent variable is reported as absent, not as blank", () => {
  const report = describeVariable("APP_URL", undefined);
  assert.deepEqual({ present: report.present, usable: report.usable }, { present: false, usable: false });
});

test("var-02 a whitespace-only value is present but not usable — the .trim() rule", () => {
  // This is the distinction that turns "it is not set" into "it is set and wrong", which is a
  // different remedy.
  const report = describeVariable("APP_URL", "   ");
  assert.equal(report.present, true);
  assert.equal(report.usable, false);
  assert.equal(report.surroundingWhitespace, true);
});

test("var-03 a trailing newline is visible without revealing the value", () => {
  // Pasting a value out of a terminal is the single most common real cause, and it is invisible
  // in the dashboard.
  const report = describeVariable("APP_URL", "https://school.example.com\n");
  assert.equal(report.containsNewline, true);
  assert.equal(report.usable, true);
  assert.equal(report.surroundingWhitespace, true);
});

test("var-04 a secret's value and length are both withheld", () => {
  // Length alone narrows a secret, and a short one is a real risk. The minimum the code enforces
  // is the only length-related fact worth returning.
  const report = describeVariable("BETTER_AUTH_SECRET", "x".repeat(40));
  assert.equal(report.secret, true);
  assert.equal("length" in report, false, "the length of a secret was disclosed");
  assert.equal(report.meetsMinimumLength, true);
  assert.equal(describeVariable("BETTER_AUTH_SECRET", "short").meetsMinimumLength, false);
});

test("var-05 a non-secret variable reports its length, a secret never does", () => {
  assert.equal(describeVariable("APP_URL", "https://school.example.com").length, 26);
  assert.equal(describeVariable("SMTP_PASSWORD", "hunter2").length, undefined);
  assert.equal(describeVariable("SMTP_PASSWORD", "hunter2").secret, true);
});

test("var-06 a connection string yields the role and password presence, never the password", () => {
  const report = describeVariable("DATABASE_URL", APP_DB);
  assert.equal(report.url.parseable, true);
  assert.equal(report.url.username, "app_runtime");
  assert.equal(report.url.hasPassword, true);
  assert.equal(report.url.scheme, "postgresql");
  assert.equal(report.url.poolerHostname, false);
  const serialized = JSON.stringify(report);
  for (const forbidden of ["S3CRET", "db.invalid", "require"]) {
    assert.equal(serialized.includes(forbidden), false, `${forbidden} reached the response`);
  }
});

test("var-07 a connection string without a password is reported as such", () => {
  assert.equal(describeVariable("AUTH_DATABASE_URL", "postgresql://better_auth_runtime@host/db").url.hasPassword, false);
});

test("var-08 an unparseable connection string is reported as unparseable, not as absent", () => {
  // "It is missing" and "it is set to something that will never work" need different remedies.
  const report = describeVariable("DATABASE_URL", "postgres://not a url");
  assert.equal(report.present, true);
  assert.equal(report.url.parseable, false);
});

test("var-09 the fingerprint is returned because it is a non-secret digest", () => {
  const report = describeVariable("DATABASE_URL", APP_DB, () => "a".repeat(64));
  assert.equal(report.url.fingerprint, "a".repeat(64));
});

test("var-10 no value of any kind appears anywhere in a full report", () => {
  // The blanket rule, asserted over the shape the endpoint actually returns.
  const variables = [
    describeVariable("DATABASE_URL", APP_DB, () => "f".repeat(64)),
    describeVariable("AUTH_DATABASE_URL", AUTH_DB, () => "f".repeat(64)),
    describeVariable("BETTER_AUTH_SECRET", "SUPERSECRETVALUE".repeat(3)),
    describeVariable("UPLOAD_INTENT_SECRET", "ANOTHERSECRETVALUE"),
    describeVariable("SMTP_PASSWORD", "MAILPASSWORD"),
    describeVariable("APP_URL", "https://school.example.com"),
    describeVariable("DB_APP_ROLE", "authenticated"),
  ];
  const serialized = JSON.stringify(variables);
  for (const forbidden of ["S3CRET", "SUPERSECRETVALUE", "ANOTHERSECRETVALUE", "MAILPASSWORD", "db.invalid"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test("var-11 the build report names the commit, because a stale build is the real cause", () => {
  // A deployment built before a fix was merged cannot contain it, however many times Redeploy is
  // pressed. Without the commit in the response, that is not checkable from outside.
  const build = describeBuild({
    VERCEL_GIT_COMMIT_SHA: "b4383bcabcdef1234567890",
    VERCEL_GIT_COMMIT_REF: "master",
    VERCEL_ENV: "production",
    VERCEL_URL: "project-abc.vercel.app",
    VERCEL_REGION: "fra1",
  });
  assert.equal(build.commitShort, "b4383bc");
  assert.equal(build.branch, "master");
  assert.equal(build.environment, "production");
  assert.equal(build.region, "fra1");
});

test("var-12 the environment is reported, because Preview scoping is the second real cause", () => {
  // The same variable scoped to Production is absent on a Preview deployment.
  assert.equal(describeBuild({ VERCEL_ENV: "preview" }).environment, "preview");
});

test("var-13 a blank required variable is reported as blank, not as missing", () => {
  // "present but empty" and "absent" have different remedies, and the health route must not invite
  // an operator to add a variable that already exists.
  const route = readFileSync("src/app/api/health/route.ts", "utf8");
  assert.match(route, /blankRuntime/, "the route does not distinguish a blank value from an absent one");
  assert.match(route, /blank:blankRuntime/, "the blank list never reaches the response");
});
