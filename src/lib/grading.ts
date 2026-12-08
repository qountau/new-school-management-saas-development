/**
 * Grading scale rules, expressed once and used by three callers: the settings form
 * (to refuse a bad save before it reaches the database), the server action (to
 * produce a readable message instead of a raw 23P01), and the unit tests below.
 *
 * The database is the authority. `school_grading_scales_no_overlap` is an exclusion
 * constraint and `grade_for_percentage()` is a SQL function, so a bad scale cannot be
 * stored even if this file were deleted. What lives here is the *explanation* — which
 * band is wrong and why — and the arithmetic that must agree with SQL, which the
 * tests in tests/unit/grading-scale.test.mjs check band by band.
 *
 * Why closed bands and a "highest lower bound reached" lookup:
 *
 *   A school writes its scale in integers — A 80-100, B 70-79, C 0-69 — because that
 *   is how a scale is published. Marks, however, are decimals: a pupil can score 79.5.
 *   MEASURED with the obvious implementation (select the band where
 *   `pct between min and max`), 79.5 matched no band and the report card printed a
 *   blank grade for a mark the school had entered. Two changes remove that:
 *
 *     1. bands are closed [min, max] and may not even share an endpoint, so the
 *        stored data has no gaps the school did not intend; and
 *     2. the lookup picks the band with the highest min the percentage has reached,
 *        so 79.5 belongs to B — the band a headmaster would say it belongs to. The
 *        consequence, stated because it is a decision and not an accident: a pupil
 *        must REACH a band's lower bound to earn it. Under A 80-100 / B 70-79 / C 0-69,
 *        69.5 earns C, because 70 has not been reached. Measured in
 *        tests/audit/sweep-3-grading-edges.mjs along with the SQL function, which
 *        grades the same way.
 */

export type GradeBand = { name: string; min: number; max: number; description?: string | null };

export type ScaleProblem =
  | { kind: "empty" }
  | { kind: "duplicate-name"; name: string }
  | { kind: "bounds"; name: string }
  | { kind: "overlap"; a: string; b: string }
  | { kind: "gap"; after: string; from: number };

export const GRADE_NAME_MAX = 20;
export const GRADE_DESCRIPTION_MAX = 200;

/**
 * Validate a whole scale and return every problem, not just the first.
 *
 * `requireCoverage` exists because the two callers want different strictness: the
 * settings form saves a complete scale and should refuse one that leaves a range of
 * percentages ungraded, while a partial edit (adding one band at a time) is a
 * legitimate intermediate state on the way there. The route passes true; nothing in
 * the database depends on it.
 */
export function validateScale(bands: GradeBand[], opts: { requireCoverage?: boolean } = {}): ScaleProblem[] {
  const problems: ScaleProblem[] = [];
  if (bands.length === 0) return [{ kind: "empty" }];

  const seen = new Set<string>();
  for (const b of bands) {
    const key = b.name.trim().toLowerCase();
    if (seen.has(key)) problems.push({ kind: "duplicate-name", name: b.name.trim() });
    seen.add(key);
    if (!(b.min >= 0 && b.max <= 100) || b.min > b.max) problems.push({ kind: "bounds", name: b.name.trim() });
  }

  const sorted = [...bands].sort((a, b) => a.min - b.min);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    // Closed bands: touching at a single point is still an overlap, because that
    // percentage would belong to two grades and the lookup would have to pick one
    // arbitrarily. `prev.max >= cur.min` refuses both the true overlap and the touch.
    if (prev.max >= cur.min) problems.push({ kind: "overlap", a: prev.name, b: cur.name });
    // Adjacent integer bands ("69 then 70") are NOT a coverage gap. They leave 69.5
    // outside every closed interval, and the obvious reading is "reject it" — but a
    // school publishes whole numbers and marks arrive with decimals, so rejecting the
    // natural scale would reject every scale anyone would type. The hundredth is closed
    // at READ time instead: gradeForPercentage() and grade_for_percentage() both resolve
    // by the highest lower bound reached, so 69.5 earns the grade above 69. Coverage
    // below therefore only has to prove the scale starts at 0 and ends at 100; a gap
    // wider than one point is a genuine hole and is reported.
    else if (cur.min - prev.max > 1 && opts.requireCoverage) {
      problems.push({ kind: "gap", after: prev.name, from: prev.max });
    }
  }

  if (opts.requireCoverage && sorted.length > 0 && sorted[0]!.min > 0) {
    problems.push({ kind: "gap", after: "—", from: 0 });
  }
  if (opts.requireCoverage && sorted[sorted.length - 1]!.max < 100) {
    problems.push({ kind: "gap", after: sorted[sorted.length - 1]!.name, from: sorted[sorted.length - 1]!.max });
  }

  return problems;
}

/**
 * The grade a percentage earns under a scale — the same answer as
 * `grade_for_percentage()`, computed here so a unit test can prove the two agree
 * without a database.
 *
 * Returns null when no band has been reached (a scale that starts above zero, or no
 * scale at all). 100 is covered by the scale's top band even when that band's max is
 * below 100, mirroring the SQL arm that stops the best mark in the school printing
 * blank.
 */
export function gradeForPercentage(bands: GradeBand[], percentage: number | null | undefined): string | null {
  if (percentage === null || percentage === undefined || Number.isNaN(percentage) || !Number.isFinite(percentage)) return null;
  if (bands.length === 0) return null;

  const topMax = Math.max(...bands.map((b) => b.max));
  const eligible = bands.filter((b) => percentage >= b.min || (percentage === 100 && b.max === topMax));
  if (eligible.length === 0) return null;
  return eligible.reduce((best, b) => (b.min > best.min ? b : best)).name;
}

/** The band a percentage falls in, for the settings preview. */
export function bandForPercentage(bands: GradeBand[], percentage: number): GradeBand | null {
  const name = gradeForPercentage(bands, percentage);
  return name === null ? null : (bands.find((b) => b.name === name) ?? null);
}
