/**
 * Section 4 — mandatory check C, regression scenario 6.
 *
 * "Cleanup cannot delete a referenced object, a newly uploaded object, or an object
 *  belonging to another tenant; pagination, retries and idempotency are safe."
 *
 * Nothing here touches a real bucket. `executeCleanup` takes every dependency as an
 * argument, so the whole worker runs against an in-memory object store: no live R2 object is
 * listed or deleted by this file, by construction.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { executeCleanup } = await import("../../src/lib/storage/cleanup-runner.ts");
const { findCleanupCandidates, parseGraceHours, MIN_CLEANUP_GRACE_HOURS } = await import("../../src/lib/storage/cleanup-core.ts");

const HOUR = 60 * 60 * 1000;
const SCHOOL_A = "aaaaaaaa-0000-0000-0000-000000000000";
const SCHOOL_B = "bbbbbbbb-0000-0000-0000-000000000000";
const key = (school, name) => `uploads/${school}/${name}`;

/**
 * A world with an object store, a reference table and a deletion queue. Every call is
 * recorded so the assertions can be about what the worker DID, not only what it returned.
 */
function makeWorld({ objects = [], referenced = [], deletions = [], pages } = {}) {
  const store = new Map(objects.map((o) => [o.key, o]));
  const refs = new Set(referenced);
  const queue = deletions.map((d) => ({ ...d }));
  const calls = { removed: [], lease: 0, runs: [], cursor: null, deletes: [] };
  const pageList = pages ?? [{ objects }];
  let pageIndex = 0;

  const deps = {
    acquireLease: async () => { calls.lease += 1; return `lease-${calls.lease}`; },
    releaseLease: async () => undefined,
    startRun: async () => { const id = calls.runs.length + 1; calls.runs.push({ id, status: "started" }); return id; },
    finishRun: async (id, counts, status) => { calls.runs[id - 1] = { id, status, counts }; },
    peekDeletions: async (limit) => queue.slice(0, limit),
    claimDeletions: async (limit) => queue.splice(0, limit),
    finishDeletion: async (id, success, error) => { calls.deletes.push({ id, success, error }); },
    getCursor: async () => calls.cursor,
    advanceCursor: async (token) => { calls.cursor = token; },
    listPage: async () => pageList[Math.min(pageIndex++, pageList.length - 1)],
    referencedPaths: async (keys) => keys.filter((k) => refs.has(k)),
    remove: async (k) => { calls.removed.push(k); store.delete(k); },
  };
  return { deps, calls, store, refs, queue };
}

const obj = (k, ageHours = 48, size = 10) => ({ key: k, size, lastModified: new Date(Date.now() - ageHours * HOUR) });

test("C1 cleanup never deletes a referenced object", async () => {
  const referencedKey = key(SCHOOL_A, "referenced.pdf");
  const orphanKey = key(SCHOOL_A, "orphan.pdf");
  const world = makeWorld({
    objects: [obj(referencedKey), obj(orphanKey)],
    referenced: [referencedKey],
  });
  const result = await executeCleanup(world.deps, false, 24);
  assert.deepEqual(world.calls.removed, [orphanKey], "cleanup removed something other than the orphan");
  assert.equal(result.counts.orphans, 1);
  assert.ok(world.store.has(referencedKey), "the referenced object was deleted");
});

test("C2 cleanup never deletes a NEW object, however unreferenced it is", async () => {
  // The race this guards: a file is uploaded to the bucket before its row is committed. A
  // worker that deleted every unreferenced key would destroy a live upload mid-flight.
  const fresh = key(SCHOOL_A, "just-uploaded.pdf");
  const old = key(SCHOOL_A, "abandoned.pdf");
  const world = makeWorld({ objects: [obj(fresh, 0.1), obj(old, 100)] });
  await executeCleanup(world.deps, false, 24);
  assert.deepEqual(world.calls.removed, [old], "cleanup deleted an object younger than the grace period");
  assert.ok(world.store.has(fresh));
});

test("C3 the grace period cannot be set to something unsafe", () => {
  // A caller-controlled query parameter must not be able to turn cleanup into "delete
  // everything unreferenced right now".
  for (const bad of ["0", "1", "23", "721", "-5", "abc", "", "24.5", "999999999"]) {
    assert.equal(parseGraceHours(bad), null, `grace_hours=${JSON.stringify(bad)} was accepted`);
  }
  assert.equal(parseGraceHours("24"), 24);
  assert.equal(parseGraceHours(String(MIN_CLEANUP_GRACE_HOURS)), MIN_CLEANUP_GRACE_HOURS);
  assert.throws(() => findCleanupCandidates([obj(key(SCHOOL_A, "x.pdf"), 999)], new Set(), 0), RangeError);
});

test("C4 cleanup stays inside the application namespace and never touches a foreign prefix", async () => {
  // Objects outside uploads/ are not ours to delete, even when the bucket also holds them.
  const outside = ["backups/db.dump", "system/config.json", "uploads-evil/trap.pdf", "other/tenant-x.pdf"];
  const ours = key(SCHOOL_A, "ours.pdf");
  const world = makeWorld({ objects: [...outside.map((k) => obj(k, 999, 1024)), obj(ours, 999)] });
  await executeCleanup(world.deps, false, 24);
  assert.deepEqual(world.calls.removed, [ours], "cleanup deleted a key outside the uploads namespace");
});

test("C5 cleanup crosses schools only where it is supposed to, and never widens a reference", async () => {
  // Two tenants, one orphan each. Both are legitimately orphaned, so both are collected: the
  // worker is platform-wide by design. What must not happen is treating a reference in ONE
  // school as protection for another school's object, or vice versa.
  const aKey = key(SCHOOL_A, "a-orphan.pdf");
  const bKey = key(SCHOOL_B, "b-referenced.pdf");
  const bOrphan = key(SCHOOL_B, "b-orphan.pdf");
  const world = makeWorld({ objects: [obj(aKey), obj(bKey), obj(bOrphan)], referenced: [bKey] });
  await executeCleanup(world.deps, false, 24);
  assert.deepEqual(world.calls.removed.sort(), [aKey, bOrphan].sort());
  assert.ok(world.store.has(bKey), "a referenced object in another school was deleted");
});

test("C6 a page with a continuation token is followed, and the cursor is only advanced after success", async () => {
  const first = [obj(key(SCHOOL_A, "p1.pdf"))];
  const second = [obj(key(SCHOOL_B, "p2.pdf"))];
  const world = makeWorld({ pages: [{ objects: first, nextToken: "TOKEN-2" }, { objects: second }] });
  const result = await executeCleanup(world.deps, false, 24);
  assert.equal(result.hasMore, true, "a truncated page must report that more work exists");
  assert.equal(world.calls.cursor, "TOKEN-2", "the cursor was not advanced to the continuation token");
  assert.deepEqual(world.calls.removed, [first[0].key], "only the objects on the processed page may be deleted");
});

test("C7 a dry run changes nothing at all", async () => {
  const world = makeWorld({
    objects: [obj(key(SCHOOL_A, "orphan.pdf"), 999)],
    deletions: [{ id: "d1", school_id: SCHOOL_A, storage_path: key(SCHOOL_A, "queued.pdf") }],
  });
  const result = await executeCleanup(world.deps, true, 24);
  assert.equal(result.counts.orphans, 1, "a dry run should still report what it would delete");
  assert.deepEqual(world.calls.removed, [], "a dry run deleted an object");
  assert.equal(world.calls.lease, 0, "a dry run took a lease");
  assert.equal(world.calls.runs.length, 0, "a dry run wrote a run record");
  assert.equal(world.calls.cursor, null, "a dry run moved the cursor");
  assert.deepEqual(world.calls.deletes, [], "a dry run finalized a queued deletion");
  assert.equal(world.queue.length, 1, "a dry run consumed the deletion queue");
});

test("C8 a second concurrent run is skipped, so two workers cannot interleave deletions", async () => {
  const world = makeWorld({ objects: [obj(key(SCHOOL_A, "orphan.pdf"))] });
  world.deps.acquireLease = async () => null; // the lease is already held elsewhere
  const result = await executeCleanup(world.deps, false, 24);
  assert.equal(result.skipped, true);
  assert.deepEqual(world.calls.removed, [], "a run without the lease deleted something");
});

test("C9 a failed deletion is retried idempotently, and a storage error does not abort the sweep", async () => {
  const good = key(SCHOOL_A, "good.pdf");
  const bad = key(SCHOOL_A, "bad.pdf");
  const world = makeWorld({
    objects: [obj(bad, 999), obj(good, 999)],
    deletions: [{ id: "q1", school_id: SCHOOL_A, storage_path: key(SCHOOL_A, "queued.pdf") }],
  });
  const realRemove = world.deps.remove;
  world.deps.remove = async (k) => {
    if (k.endsWith("bad.pdf")) throw Object.assign(new Error("storage unavailable"), { name: "InternalError" });
    return realRemove(k);
  };
  const result = await executeCleanup(world.deps, false, 24);
  assert.equal(result.counts.failures, 1, "the failed delete should be counted");
  // Two successful removes: the queued deletion, then good.pdf — the sweep CONTINUED past
  // the failure. My first version of this assertion listed only the queued one and failed,
  // which is the sweep working correctly.
  assert.deepEqual(
    world.calls.removed.sort(),
    [key(SCHOOL_A, "good.pdf"), key(SCHOOL_A, "queued.pdf")].sort(),
    "the sweep stopped instead of continuing",
  );
  assert.ok(!world.store.has(good), "a delete after the failure did not run");
  assert.ok(world.store.has(bad), "a failed delete removed the object anyway");
  assert.equal(world.calls.deletes.length, 1);
  assert.equal(world.calls.deletes[0].success, true, "the queued deletion was not finalized");
  assert.equal(world.calls.runs[0].status, "partial", "a run with failures must not report completed");
});

test("C10 an exception while listing marks the run failed and still releases the lease", async () => {
  const world = makeWorld({ objects: [] });
  let released = 0;
  world.deps.releaseLease = async () => { released += 1; };
  world.deps.listPage = async () => { throw new Error("bucket unreachable"); };
  await assert.rejects(() => executeCleanup(world.deps, false, 24));
  assert.equal(released, 1, "the lease leaked after a failure");
  assert.equal(world.calls.runs[0].status, "failed", "the run was not marked failed");
});
