/**
 * Deployment configuration gate.
 *
 * The failure this covers, measured in production: required variables were absent, so
 * `src/db/auth.ts` threw while its module was evaluated, and EVERY route answered the host's
 * opaque error page — "A server error occurred. Reload to try again." with an `ERROR <digits>`
 * digest. No variable was named anywhere, and the operator spent the next while looking for an
 * application bug that did not exist.
 *
 * The rules below are the ones the boot-time throws enforce. They are asserted here because the
 * gate and the application must fail for the SAME reasons: a gate that passes while the app throws
 * replaces an opaque error with a misleading one, which is worse.
 */
import "../storage/register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectRuntimeConfiguration, REQUIRED_RUNTIME_VARIABLES } from "../../src/lib/config/issues.ts";
import { readFileSync } from "node:fs";
import { renderConfigurationDocument } from "../../src/lib/config/page.ts";

const COMPLETE_PRODUCTION_ENV = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://app_runtime:secret@db.example.com:5432/school",
  AUTH_DATABASE_URL: "postgresql://better_auth_runtime:secret@db.example.com:5432/school",
  AUTH_DB_ROLE: "better_auth_runtime",
  AUTH_DB_SCHEMA: "better_auth",
  BETTER_AUTH_SECRET: "x".repeat(32),
  APP_URL: "https://school.example.com",
  DB_APP_ROLE: "authenticated",
  UPLOAD_INTENT_SECRET: "u".repeat(32),
};
const withEnv = (overrides = {}) => ({ ...COMPLETE_PRODUCTION_ENV, ...overrides });
const issuesOf = (report) => (report.ready ? [] : report.issues);
const variablesOf = (report) => issuesOf(report).map((issue) => issue.variable);
const find = (report, variable) => issuesOf(report).find((issue) => issue.variable === variable);

test("CFG-01 a fully configured production deployment passes", () => {
  assert.deepEqual(inspectRuntimeConfiguration(withEnv()), { ready: true });
});

test("CFG-02 every missing required variable is reported at once, not one at a time", () => {
  // The real incident had several missing. Reporting one per deploy cycle is how an operator ends
  // up redeploying five times to learn five facts.
  const report = inspectRuntimeConfiguration({ NODE_ENV: "production" });
  assert.equal(report.ready, false);
  assert.deepEqual(variablesOf(report).sort(), ["APP_URL", "AUTH_DATABASE_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "DB_APP_ROLE", "UPLOAD_INTENT_SECRET"]);
  for (const issue of report.issues) assert.equal(issue.code, "missing");
});

test("CFG-03 a whitespace-only value counts as missing, exactly as .trim() in the app does", () => {
  const report = inspectRuntimeConfiguration(withEnv({ DATABASE_URL: "   " }));
  assert.equal(report.ready, false);
  assert.deepEqual(variablesOf(report), ["DATABASE_URL"]);
});

test("CFG-03b production refuses to run without its RLS role", () => {
  // src/lib/db.ts throws in production without DB_APP_ROLE because the app would otherwise run as
  // the database owner and bypass every row-level-security policy. The gate must say so rather than
  // pass and let the app throw.
  assert.equal(find(inspectRuntimeConfiguration(withEnv({ DB_APP_ROLE: "" })), "DB_APP_ROLE")?.code, "missing");
  assert.equal(find(inspectRuntimeConfiguration(withEnv({ DB_APP_ROLE: "Authenticated" })), "DB_APP_ROLE")?.code, "invalid");
});

test("CFG-04 a short BETTER_AUTH_SECRET fails before the app is asked to sign anything", () => {
  const report = inspectRuntimeConfiguration(withEnv({ BETTER_AUTH_SECRET: "short" }));
  assert.equal(find(report, "BETTER_AUTH_SECRET")?.code, "too_short");
});

test("CFG-05 APP_URL must be a bare origin — a path is refused", () => {
  // A path silently shifts every emailed verification and reset link under a prefix.
  assert.equal(find(inspectRuntimeConfiguration(withEnv({ APP_URL: "https://school.example.com/app" })), "APP_URL")?.code, "invalid");
  assert.equal(find(inspectRuntimeConfiguration(withEnv({ APP_URL: "http://school.example.com" })), "APP_URL")?.code, "invalid");
  assert.equal(find(inspectRuntimeConfiguration(withEnv({ APP_URL: "https://school.example.com/" })), "APP_URL"), undefined);
});

test("CFG-06 production refuses a shared database role — the security boundary is not softened", () => {
  const report = inspectRuntimeConfiguration(
    withEnv({ AUTH_DATABASE_URL: "postgresql://app_runtime:other@db.example.com:5432/school" }),
  );
  assert.equal(find(report, "AUTH_DATABASE_URL")?.code, "shared_role");
});

test("CFG-07 production refuses a login that does not match AUTH_DB_ROLE", () => {
  const report = inspectRuntimeConfiguration(
    withEnv({
      AUTH_DB_ROLE: "better_auth_runtime",
      AUTH_DATABASE_URL: "postgresql://some_other_role:secret@db.example.com:5432/school",
    }),
  );
  assert.equal(find(report, "AUTH_DATABASE_URL")?.code, "role_mismatch");
});

test("CFG-08 production refuses a wrong AUTH_DB_SCHEMA", () => {
  const report = inspectRuntimeConfiguration(withEnv({ AUTH_DB_SCHEMA: "public" }));
  assert.equal(find(report, "AUTH_DB_SCHEMA")?.code, "wrong_schema");
});

test("CFG-09 two connection strings on different databases is named as such", () => {
  // This is the failure that produces `target validation failed: different_database` from
  // src/db/auth.ts — the single most confusing boot error to read in a Vercel log.
  const report = inspectRuntimeConfiguration(
    withEnv({ AUTH_DATABASE_URL: "postgresql://better_auth_runtime:secret@db.example.com:5432/other" }),
  );
  assert.equal(find(report, "DATABASE_TARGET_FINGERPRINT")?.code, "different_database");
});

test("CFG-10 a fingerprint that does not match the configured database is refused", () => {
  const report = inspectRuntimeConfiguration(withEnv({ DATABASE_TARGET_FINGERPRINT: "0".repeat(64) }));
  assert.equal(find(report, "DATABASE_TARGET_FINGERPRINT")?.code, "expected_mismatch");
});

test("CFG-11 development is not gated on the production-only role rules", () => {
  // A developer running `next dev` against one local login must not be locked out of the app.
  const report = inspectRuntimeConfiguration({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://local:local@127.0.0.1:5432/school",
    AUTH_DATABASE_URL: "postgresql://local:local@127.0.0.1:5432/school",
    BETTER_AUTH_SECRET: "x".repeat(32),
    APP_URL: "http://localhost:3000",
    UPLOAD_INTENT_SECRET: "u".repeat(32),
  });
  assert.deepEqual(report, { ready: true });
});

test("CFG-12 no configured VALUE ever appears in an issue, a code or a message", () => {
  // The page carrying these issues is served without authentication. A password or a hostname here
  // would be the worst possible place to leak one.
  const secrets = {
    DATABASE_URL: "postgresql://app_runtime:S3CRETONE@db-one.example.com:5432/school",
    AUTH_DATABASE_URL: "postgresql://better_auth_runtime:S3CRETTWO@db-two.example.com:5432/school",
    DATABASE_TARGET_FINGERPRINT: "0".repeat(64),
    AUTH_DB_SCHEMA: "public",
  };
  const report = inspectRuntimeConfiguration(withEnv(secrets));
  assert.equal(report.ready, false);
  const serialized = JSON.stringify(report);
  for (const forbidden of ["S3CRETONE", "S3CRETTWO", "db-one.example.com", "db-two.example.com", "postgresql://"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test("CFG-12b the required set is shared, so the endpoint and the gate cannot drift", () => {
  // /api/health now reads this list instead of restating it. The incident that motivated it: an
  // operator had every variable they knew about, saw only "required_configuration_missing", and
  // compared two lists by eye. The response names what is missing now.
  const route = read("src/app/api/health/route.ts");
  assert.match(route, /REQUIRED_RUNTIME_VARIABLES/, "the health route restates the required list instead of sharing it");
  assert.match(route, /missing:missingRuntime/, "the health route does not name the missing variables");
  assert.deepEqual([...REQUIRED_RUNTIME_VARIABLES].sort(), [
    "APP_URL", "AUTH_DATABASE_URL", "BETTER_AUTH_SECRET", "DATABASE_URL", "DB_APP_ROLE", "UPLOAD_INTENT_SECRET",
  ]);
  // Every one of them must actually make the gate fail, or the list means nothing.
  for (const name of REQUIRED_RUNTIME_VARIABLES) {
    const report = inspectRuntimeConfiguration(withEnv({ [name]: "" }));
    assert.equal(report.ready, false, `${name} is listed as required but the gate accepts its absence`);
    assert.ok(variablesOf(report).includes(name), `${name} is missing but not reported`);
  }
});

test("CFG-12c a vague target warning names the variable it is actually about", () => {
  // `provider_identity_unverified` covered both "no fingerprint" and "cannot verify because a URL
  // will not parse". Adding a fingerprint does not fix the second, and an operator who sets one
  // that is already set loses a deploy cycle to learn nothing.
  const route = read("src/app/api/health/route.ts");
  assert.match(route, /\["DATABASE_TARGET_FINGERPRINT"\]/, "the warning does not name the fingerprint variable");
  // A malformed URL must NOT be reported as missing: the variable exists and needs correcting.
  // The invalid_configuration branch must not carry a `missing` field.
  const invalid = route.slice(route.indexOf("invalid_configuration"), route.indexOf("invalid_configuration") + 120);
  assert.ok(!invalid.includes("missing"), "a malformed URL is reported as something it is not");
});

test("CFG-13 the rendered page names the variables and shows no value", () => {
  const report = inspectRuntimeConfiguration({ NODE_ENV: "production", DATABASE_URL: "postgresql://app:S3CRETVALUE@h.example.com/school" });
  assert.equal(report.ready, false);
  const html = renderConfigurationDocument(report.issues, { commit: "c08d15c", environment: "production", region: "fra1" });
  assert.match(html, /This deployment is not configured yet/);
  for (const variable of variablesOf(report)) assert.match(html, new RegExp(variable));
  // The password and the hostname, not the substring "SECRET" — a variable NAME contains that.
  assert.equal(html.includes("S3CRETVALUE"), false, "a configured value reached the page");
  assert.equal(html.includes("h.example.com"), false, "a hostname reached the page");
  assert.match(html, /noindex/, "a misconfiguration page must not be indexed");
});

test("CFG-14 the gate is separate from the application, so a thrown import cannot take it down", () => {
  // Structural assertion: the gate must not import the modules that throw at evaluation time.
  // If it did, it would fail in exactly the case it exists to handle.
  const source = read("src/proxy.ts");
  for (const forbidden of ["@/db\"", "@/db/auth\"", "@/lib/better-auth\""]) {
    assert.equal(source.includes(forbidden), false, `the gate imports ${forbidden}, which throws at module load`);
  }
});

test("CFG-15 /api/health is excluded from the gate", () => {
  // The endpoint that explains a broken deployment must not sit behind the gate: an operator would
  // then see the gate instead of the reason.
  const source = read("src/proxy.ts");
  assert.match(source, /api\/health/);
  const matcher = source.slice(source.indexOf("matcher:"), source.indexOf("matcher:") + 400);
  assert.match(matcher, /api\/health/, "the health path is not excluded by the matcher");
});

function read(path) {
  return readFileSync(path, "utf8");
}

test("CFG-28 every variable the app throws over at import time is known to the gate", () => {
  // The drift this guards against is real and was caught while building this: DB_APP_ROLE made
  // src/lib/db.ts throw in production, and the gate did not know it existed. A gate that passes
  // while the application throws is worse than no gate — it replaces an opaque error with a
  // misleading one. Every module that throws on missing configuration must be listed here, and
  // its variable must appear in the gate.
  const bootThrowingModules = ["src/db/index.ts", "src/db/auth.ts", "src/lib/db.ts", "src/lib/better-auth.ts"];
  const gate = read("src/lib/config/issues.ts");
  for (const path of bootThrowingModules) {
    const source = read(path);
    const thrown = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((match) => match[1]);
    const required = new Set(thrown.filter((name) => /DATABASE_URL|BETTER_AUTH_SECRET|APP_URL|DB_APP_ROLE/.test(name)));
    for (const name of required) {
      assert.ok(gate.includes(name), `${path} requires ${name} at import time but the gate does not check it`);
    }
  }
});
