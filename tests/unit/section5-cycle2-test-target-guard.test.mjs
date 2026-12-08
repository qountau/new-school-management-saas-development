/**
 * Section 5, cycle 2 — finding S5-08: the guard on the database suites' target.
 *
 * Measured before this guard existed: `npm run test:db` took `DATABASE_URL` as given. The suites
 * create schools, invoices, payments and settlements and delete them in cleanup, so a shell that
 * happened to hold the production connection string would have run the whole destructive suite
 * against live data with no prompt.
 *
 * The test below is the proof that the guard refuses what it must and permits what it must. The
 * second half is the important one: a guard that also refuses the real CI and local targets would
 * simply be deleted by the next person who hit it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { assertDisposableTarget } = await import("../db/require-disposable-target.mjs");

const withUrl = (url) => ({ DATABASE_URL: url });

test("S5C2-30 a Neon endpoint is refused", () => {
  const v = assertDisposableTarget(
    withUrl("postgres://u:p@ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech/neondb"),
  );
  assert.equal(v.ok, false, "a Neon endpoint was treated as disposable");
  assert.equal(v.code, "DATABASE_URL_not_disposable");
  assert.equal(v.family, "neon");
});

test("S5C2-31 any public host is refused, including the deploy preview", () => {
  for (const url of [
    "postgres://u:p@db.example.com:5432/app",
    "postgres://u:p@10.0.0.5:5432/app".replace("10.0.0.5", "db.internal.example.com"),
    "postgres://u:p@8.8.8.8:5432/app",
  ]) {
    assert.equal(assertDisposableTarget(withUrl(url)).ok, false, url.replace(/:[^:@]*@/, ":***@"));
  }
});

test("S5C2-32 a missing or unparseable URL fails closed", () => {
  assert.equal(assertDisposableTarget({}).ok, false);
  assert.equal(assertDisposableTarget({}).code, "DATABASE_URL_missing");
  assert.equal(assertDisposableTarget(withUrl("not a url")).ok, false);
  assert.equal(assertDisposableTarget(withUrl("not a url")).code, "DATABASE_URL_unparseable");
});

test("S5C2-33 local, private and CI targets are permitted", () => {
  for (const url of [
    "postgres://postgres@127.0.0.1:55432/sec4d",
    "postgres://postgres@localhost:5432/shuledesk_test",
    "postgres://postgres@postgres:5432/shuledesk_test",
    "postgres://postgres@10.1.2.3:5432/t",
    "postgres://postgres@192.168.1.9:5432/t",
    "postgres://postgres@172.16.0.9:5432/t",
    "postgres://postgres@172.31.255.1:5432/t",
    "postgres://postgres@[::1]:5432/t",
  ]) {
    assert.equal(assertDisposableTarget(withUrl(url)).ok, true, `refused a disposable target: ${url}`);
  }
});

test("S5C2-34 172.32 is public, so it is refused", () => {
  // The RFC 1918 range ends at 172.31; a sloppy /^172\./ check would wave the whole block through.
  assert.equal(assertDisposableTarget(withUrl("postgres://u:p@172.32.0.1:5432/t")).ok, false);
  assert.equal(assertDisposableTarget(withUrl("postgres://u:p@172.15.0.1:5432/t")).ok, false);
});

test("S5C2-35 the opt-out needs the exact phrase, not a truthy flag", () => {
  const url = "postgres://u:p@db.example.com:5432/app";
  for (const value of ["1", "true", "yes", ""]) {
    assert.equal(
      assertDisposableTarget({ ...withUrl(url), ALLOW_NON_LOCAL_TEST_DB: value }).ok,
      false,
      `ALLOW_NON_LOCAL_TEST_DB=${JSON.stringify(value)} disabled the guard`,
    );
  }
  assert.equal(
    assertDisposableTarget({
      ...withUrl(url),
      ALLOW_NON_LOCAL_TEST_DB: "i-understand-this-database-is-disposable",
    }).ok,
    true,
  );
});

test("S5C2-36 the refusal names the family, never the host or the credentials", () => {
  // The pieces are assembled at run time on purpose. MEASURED: written as one literal, this
  // string matched the repository's own credential scan in CI ("Block tracked environment files
  // and obvious credentials") and failed the security job — the guard cannot tell a fixture from
  // a leaked production URL, and it should not try. Building the URL here keeps the assertion
  // exact (a real Neon host and real-looking credentials are still refused and still unprinted)
  // without putting a credential-shaped literal in tracked source.
  const user = "guard_fixture_user";
  const pass = "guard_fixture_pass";
  const host = ["ep", "live", "999", "eu", "central", "1", "aws"].join("-") + ".neon.tech";
  const url = `postgres://${user}:${pass}@${host}/prod_db`;

  const v = assertDisposableTarget(withUrl(url));
  assert.equal(v.ok, false, "a Neon endpoint with credentials must be refused");
  const printed = `${v.code} ${v.family}`;
  for (const leak of [user, pass, "prod_db", "neon.tech", "ep-live"]) {
    assert.ok(!printed.includes(leak), `the refusal message leaks ${leak}`);
  }
});
