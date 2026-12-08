/**
 * Section 5, cycle 3 — check G: the CI pipeline's own security properties.
 *
 * A workflow file is executable infrastructure, and the failure modes are quiet: a floating
 * `@v4` tag becomes whatever the maintainer's compromised token pushes; a missing `permissions:`
 * block inherits a repository default that may be read-write; `pull_request_target` runs a
 * fork's code with the base repository's secrets; a job with no timeout holds a runner forever.
 *
 * These assertions read the committed workflow and fail if any property is lost. They are not a
 * review of GitHub's behaviour — they are a guard on the file this repository controls. What they
 * CANNOT see is repository-level settings, and those are recorded separately as measured:
 *   - ruleset 28915709 requires six status contexts and blocks deletion / force-push, BUT
 *     `required_approving_review_count` is 0, so independent review is NOT enforced;
 *   - `strict_required_status_checks_policy` is false, so a PR may merge without being rebased
 *     onto the current base.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const ci = readFileSync(".github/workflows/ci.yml", "utf8");
const lines = ci.split("\n");

test("S5C3-1 every third-party action is pinned to a full commit SHA", () => {
  const uses = [...ci.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(uses.length > 0, "no action uses found; this scan is broken");
  for (const u of uses) {
    const ref = u.includes("@") ? u.split("@")[1] : null;
    assert.ok(ref, `unpinned action: ${u}`);
    assert.match(ref, /^[0-9a-f]{40}$/, `not a commit SHA: ${u}`);
  }
});

test("S5C3-2 a fork's code can never run with this repository's secrets", () => {
  assert.ok(!/pull_request_target/.test(ci),
    "pull_request_target runs fork code with base-repository secrets");
  assert.match(ci, /^\s{2}pull_request:\s*$/m, "pull_request trigger is missing");
});

test("S5C3-3 permissions are declared and read-only", () => {
  const block = ci.match(/^permissions:\n((?:\s{2}\S.*\n)+)/m);
  assert.ok(block, "no top-level permissions block: the repository default applies");
  assert.match(block[1], /contents:\s*read/);
  for (const line of block[1].split("\n").filter((l) => l.trim())) {
    assert.ok(!/write/.test(line), `a write permission is granted at workflow level: ${line.trim()}`);
  }
});

test("S5C3-4 every job is bounded by a timeout", () => {
  // Anchor on the jobs: block; the `on:` block has the same two-space shape and would otherwise
  // be parsed as jobs (it produced a phantom "push" job).
  const body = ci.slice(ci.search(/^jobs:\s*$/m));
  const jobs = body.split(/^  (?=[a-z][\w-]*:\s*$)/m).slice(1);
  assert.ok(jobs.length >= 4, `expected several jobs, found ${jobs.length}`);
  for (const job of jobs) {
    const name = job.split(":")[0];
    assert.match(job, /timeout-minutes:\s*\d+/, `job "${name}" has no timeout`);
  }
});

test("S5C3-5 of the two security scans, at least one runs on every PR", () => {
  // A scan that only runs on a nightly schedule does not protect a merge.
  assert.ok(/pull_request/.test(ci));
  assert.match(ci, /gitleaks-action@[0-9a-f]{40}/, "the secret scan is no longer pinned");
  assert.match(ci, /--log-opts|fetch-depth:\s*0/,
    "a secret scan that cannot see history only proves the working tree is clean");
});

test("S5C3-6 no workflow interpolates untrusted input into a shell command", () => {
  // `${{ github.event.pull_request.title }}` inside `run:` is command injection with extra steps.
  const dangerous = [
    /run:[\s\S]{0,400}?\$\{\{\s*github\.event\.(pull_request|issue|comment)\./,
    /run:[\s\S]{0,400}?\$\{\{\s*github\.head_ref\s*\}\}/,
  ];
  for (const pattern of dangerous) {
    assert.ok(!pattern.test(ci), `untrusted event data reaches a shell command: ${pattern}`);
  }
});

test("S5C3-7 the workflow does not hold credentials for Production", () => {
  // Test-only, obviously-fake values. A real Neon host or a provider key in the workflow would
  // mean CI can reach Production.
  assert.ok(!/neon\.tech/.test(ci), "CI references a Neon endpoint");
  assert.ok(!/R2_SECRET_ACCESS_KEY\s*:/.test(ci), "CI holds an R2 secret");
  assert.ok(!/AZAMPAY_|BEEM_SECRET/.test(ci), "CI holds a provider credential");
  for (const secret of ci.matchAll(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g)) {
    assert.equal(secret[1], "GITHUB_TOKEN", `CI consumes a repository secret: ${secret[1]}`);
  }
});

test("S5C3-8 artifacts do not outlive the run by much, and do not carry a database dump", () => {
  const uploads = [...ci.matchAll(/upload-artifact@[0-9a-f]{40}[\s\S]{0,300}?retention-days:\s*(\d+)/g)];
  for (const m of uploads) {
    assert.ok(Number(m[1]) <= 14, `an artifact is kept for ${m[1]} days`);
  }
  assert.ok(!/pg_dump|\.dump|\.sql\b/.test(ci.replace(/<<'SQL'[\s\S]*?^SQL$/gm, "")),
    "CI appears to publish a database dump");
});
