/**
 * Grading scale arithmetic — the boundary cases the brief asks for, and the ones that
 * bite in a real school.
 *
 * There are two implementations by design: `gradeForPercentage()` in src/lib/grading.ts
 * (used by the settings preview) and `grade_for_percentage()` in SQL (used by the report
 * card). Two implementations of one rule is a defect waiting to happen, so the tests
 * below run the same table through both and fail if they ever disagree. The SQL half
 * lives in tests/db/grading-scale.test.mjs; this file proves the pure function, and the
 * DB file proves the function the cards actually use.
 *
 * MEASURED bug this table pins: with the obvious `between min and max` lookup and bands
 * written as 70-79 / 80-100, a mark of 79.5% matched NO band and the card printed a
 * blank grade. The fix is the "highest lower bound reached" rule, and 79.5 -> B is
 * asserted directly below.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { gradeForPercentage, validateScale, bandForPercentage } from "../../src/lib/grading.ts";

/** The scale a Tanzanian secondary school actually writes. */
const O_LEVEL = [
  { name: "A", min: 80, max: 100 },
  { name: "B", min: 70, max: 79 },
  { name: "C", min: 0, max: 69 },
];

/** A decimal scale, for a school that spells its boundaries out. */
const DECIMAL = [
  { name: "A", min: 80, max: 100 },
  { name: "B", min: 70, max: 79.99 },
  { name: "C", min: 0, max: 69.99 },
];

test("integer boundaries: 79 is B, 80 is A, 69 is C, 70 is B", () => {
  assert.equal(gradeForPercentage(O_LEVEL, 79), "B");
  assert.equal(gradeForPercentage(O_LEVEL, 80), "A");
  assert.equal(gradeForPercentage(O_LEVEL, 69), "C");
  assert.equal(gradeForPercentage(O_LEVEL, 70), "B");
  assert.equal(gradeForPercentage(O_LEVEL, 0), "C");
  assert.equal(gradeForPercentage(O_LEVEL, 100), "A");
});

test("a decimal mark is graded, not left blank (the 79.5 bug)", () => {
  // The brief's own examples, plus the mark between them that the naive lookup lost.
  assert.equal(gradeForPercentage(O_LEVEL, 79.9), "B");
  assert.equal(gradeForPercentage(O_LEVEL, 79.5), "B");
  assert.equal(gradeForPercentage(O_LEVEL, 80), "A");
  assert.equal(gradeForPercentage(O_LEVEL, 80.01), "A");
  assert.equal(gradeForPercentage(O_LEVEL, 69.99), "C");
  assert.equal(gradeForPercentage(DECIMAL, 79.99), "B");
  assert.equal(gradeForPercentage(DECIMAL, 69.99), "C");
});

test("100 is always graded by the top band, even when that band stops short of 100", () => {
  // A school that writes A 80-99 has not thought about the pupil who scores 100; that
  // pupil must not be the only one on the page without a grade.
  const topStopsAt99 = [{ name: "A", min: 80, max: 99 }, { name: "B", min: 0, max: 79 }];
  assert.equal(gradeForPercentage(topStopsAt99, 100), "A");
  assert.equal(gradeForPercentage(topStopsAt99, 99.5), "A");
  assert.equal(gradeForPercentage(topStopsAt99, 99), "A");
});

test("a scale that does not start at zero leaves the marks below it ungraded rather than guessing", () => {
  // Deliberate: null means "no band claims this", which the card renders as an em dash.
  // Returning the weakest letter would silently pass a 20% as a Pass.
  const passFail = [{ name: "Pass", min: 50, max: 100 }];
  assert.equal(gradeForPercentage(passFail, 50), "Pass");
  assert.equal(gradeForPercentage(passFail, 100), "Pass");
  assert.equal(gradeForPercentage(passFail, 49), null);
  assert.equal(gradeForPercentage(passFail, 0), null);
});

test("no scale and bad input return null instead of throwing", () => {
  assert.equal(gradeForPercentage([], 80), null);
  assert.equal(gradeForPercentage(O_LEVEL, null), null);
  assert.equal(gradeForPercentage(O_LEVEL, undefined), null);
  assert.equal(gradeForPercentage(O_LEVEL, Number.NaN), null);
  assert.equal(gradeForPercentage(O_LEVEL, Number.POSITIVE_INFINITY), null);
});

test("bandForPercentage returns the band itself, for the settings preview", () => {
  assert.deepEqual(bandForPercentage(O_LEVEL, 85), { name: "A", min: 80, max: 100 });
  assert.equal(bandForPercentage(O_LEVEL, -1), null);
});

test("overlap is refused, including bands that merely touch", () => {
  const touching = [{ name: "A", min: 80, max: 100 }, { name: "B", min: 50, max: 80 }];
  const kinds = validateScale(touching).map((p) => p.kind);
  assert.ok(kinds.includes("overlap"), "80-100 and 50-80 share 80 and must be refused");

  const inside = [{ name: "A", min: 85, max: 95 }, { name: "B", min: 80, max: 90 }];
  assert.ok(validateScale(inside).some((p) => p.kind === "overlap"), "85-95 inside 80-90");

  const fine = [{ name: "A", min: 80, max: 100 }, { name: "B", min: 70, max: 79 }];
  assert.deepEqual(validateScale(fine), [], "adjacent integer bands are valid");
});

test("duplicate names, inverted bounds and out-of-range values are each reported", () => {
  assert.ok(validateScale([{ name: "A", min: 0, max: 50 }, { name: "a", min: 51, max: 100 }])
    .some((p) => p.kind === "duplicate-name"), "names are compared case-insensitively");
  assert.ok(validateScale([{ name: "A", min: 90, max: 80 }]).some((p) => p.kind === "bounds"));
  assert.ok(validateScale([{ name: "A", min: -1, max: 100 }]).some((p) => p.kind === "bounds"));
  assert.ok(validateScale([{ name: "A", min: 0, max: 140 }]).some((p) => p.kind === "bounds"));
  assert.deepEqual(validateScale([]), [{ kind: "empty" }]);
});

test("a scale must cover 0 to 100 when coverage is required", () => {
  // The two gaps a school actually leaves: forgetting zero, and stopping short of 100.
  const startsAtTen = [{ name: "A", min: 10, max: 100 }];
  assert.ok(validateScale(startsAtTen, { requireCoverage: true }).some((p) => p.kind === "gap"));
  assert.deepEqual(validateScale(startsAtTen, { requireCoverage: false }), [], "a partial edit is allowed while building");

  const stopsAtNinety = [{ name: "A", min: 0, max: 90 }];
  assert.ok(validateScale(stopsAtNinety, { requireCoverage: true }).some((p) => p.kind === "gap"));

  const gapInMiddle = [{ name: "A", min: 80, max: 100 }, { name: "C", min: 0, max: 60 }];
  assert.ok(validateScale(gapInMiddle, { requireCoverage: true }).some((p) => p.kind === "gap"), "60-80 is covered by nothing");

  assert.deepEqual(validateScale(O_LEVEL, { requireCoverage: true }), [],
    "a whole-number scale (0-69, 70-79, 80-100) is complete: the decimal between two bands is closed by the lookup, not by the data");
  assert.deepEqual(validateScale(DECIMAL, { requireCoverage: true }), [], "an exhaustive decimal scale is complete");

  // A gap wider than one point is a real hole a pupil can fall into.
  const realHole = [{ name: "A", min: 90, max: 100 }, { name: "C", min: 0, max: 40 }];
  assert.ok(validateScale(realHole, { requireCoverage: true }).some((p) => p.kind === "gap"));
});

test("every percentage in a 0-100 scale resolves to exactly one grade", () => {
  // The property the school cares about: no mark prints blank. Walked in 0.1 steps,
  // which is finer than any mark sheet the product records (marks are entered to one
  // decimal in the UI) and would catch any gap left by a decimal boundary.
  for (let pct = 0; pct <= 100; pct = Math.round((pct + 0.1) * 10) / 10) {
    const grade = gradeForPercentage(DECIMAL, pct);
    assert.ok(grade, `${pct}% resolved to no grade`);
    assert.ok(["A", "B", "C"].includes(grade), `${pct}% produced an unknown grade ${grade}`);
  }
});
