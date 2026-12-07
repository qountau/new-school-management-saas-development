/**
 * Section 6, cycle 17 — a rule stated twice, where only one copy is kept current.
 *
 * Cycle 17 hunted the classic maintainability defect. It found four, none of
 * them exploitable, each a trap for the next person:
 *
 *  S6-21  `src/lib/constants.ts` was imported by NOTHING, yet still offered
 *         payment method "bank" — the database's payments_method_check accepts
 *         only cash / bank_transfer / mobile_money / cheque, so a form wired to
 *         it would always fail. Its REGIONS list was also stale: 31 entries, no
 *         Songwe, and the pre-2016 "Zanzibar Urban/West" where the live text
 *         field expects Mjini Magharibi. The live forms take region/district as
 *         free text deliberately; a dead picker is worse than none. Deleted.
 *
 *  S6-22  Two different `enrollStudentAction` functions existed. The rendered
 *         dialog imported the dead one, which had no "use server", returned an
 *         English message into a field the dialog never renders, checked
 *         students.manage (no seeded role holds it) where the page uses
 *         students.update, omitted school_id and enrolled_on, and looked for an
 *         existing enrolment WITHOUT school_id — so a pupil already enrolled for
 *         that year at ANOTHER school looked enrolled here and the insert was
 *         silently skipped. The one function is now this one.
 *
 *  S6-23  `voidExpenseAction` was exported, rendered nowhere, and gated on
 *         `finance.approve_expense OR finance.manage_expenses` while the live
 *         void path needs the owner-only `finance.void_approved_expense`. In a
 *         `"use server"` file every export is a callable endpoint, so it was a
 *         reachable second door to voiding spend. The database's decide_expense
 *         still refuses the write (self-decision and permission checks), so
 *         nothing was exploitable — but safe-by-accident is not safe by design.
 *
 *  S6-24  `editStudentAction` is the ONLY caller of public.update_student, which
 *         carries the S6-10 stale-record fix — and nothing renders it. There is
 *         no screen anywhere in the app for editing a pupil's details. Recorded,
 *         not deleted and not silently "fixed": either a UI is missing or the
 *         action is, and only the owner can say which.
 *
 * These tests pin the invariants, because the deletions are easy to reverse and
 * the invariants are what keeps breaking.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import "../storage/register.mjs";
import pg from "pg";
import { PAYMENT_METHODS, PAY_STATUSES } from "../../src/dal/finance.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const ROOT = path.resolve(import.meta.dirname, "../..");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(f);
  }
  return out;
}
const SRC = walk(path.join(ROOT, "src"));
const read = (f) => fs.readFileSync(f, "utf8");

after(async () => { await pool.end(); });

test("S6C17-1 the payment-method list the app offers is exactly what the database accepts", async () => {
  const { rows } = await pool.query(
    `select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'payments_method_check'`);
  assert.equal(rows.length, 1, "the payments_method_check constraint exists");
  const inDb = [...rows[0].d.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...PAYMENT_METHODS].sort(), inDb,
    "a method the app offers that the database rejects is a form that always fails");
  assert.ok(!inDb.includes("bank"), "and specifically not the dead file's value");
});

test("S6C17-2 the invoice-status list matches the statuses the balance view can produce", async () => {
  const { rows } = await pool.query(`select pg_get_viewdef('public.invoice_balances', true) as d`);
  const arms = [...new Set([...rows[0].d.matchAll(/'(void|paid|overdue|partially_paid|unpaid)'::text/g)].map((m) => m[1]))].sort();
  assert.deepEqual([...PAY_STATUSES].sort(), arms,
    "a status the UI can filter on that the view never emits is a filter that returns nothing");
});

test("S6C17-3 there is exactly one enrollStudentAction, and the dialog imports that one", () => {
  const defined = SRC.flatMap((f) =>
    [...read(f).matchAll(/export async function (enrollStudentAction)\b/g)].map(() => path.relative(ROOT, f)));
  assert.equal(defined.length, 1, `one definition, found: ${defined.join(", ") || "none"}`);
  const dialog = read(path.join(ROOT, "src/components/students/enroll-dialog.tsx"));
  assert.ok(/from "@\/app\/\(app\)\/students\/\[id\]\/actions"/.test(dialog),
    "the rendered dialog must import the live action, not a second copy");
});

test("S6C17-4 the enrolment action scopes its duplicate check to the school", () => {
  // The defect was a query without school_id: a pupil enrolled for the same year
  // at another school looked enrolled here. Pin the predicate, not the wording.
  const live = read(path.join(ROOT, "src/app/(app)/students/[id]/actions.ts"));
  assert.ok(/where school_id = \$1 and student_id = \$2 and academic_year_id = \$3/.test(live),
    "the duplicate check must be scoped to the school");
  assert.ok(live.startsWith('"use server"'), "and it must be a server action");
  assert.ok(/requireSchool\("students\.update"\)/.test(live),
    "and it must check the permission the rest of the page checks");
});

test("S6C17-5 no server-action module exports a second void path for expenses", () => {
  const offenders = SRC.filter((f) => f.endsWith("actions.ts") && read(f).startsWith('"use server"'))
    .filter((f) => /export async function voidExpenseAction\b/.test(read(f)))
    .map((f) => path.relative(ROOT, f));
  assert.deepEqual(offenders, [], "voiding spend has one door and it is the owner-only one");
  const live = read(path.join(ROOT, "src/app/(app)/finance/actions.ts"));
  assert.ok(/export async function voidApprovedExpenseAction/.test(live), "the owner-only path still exists");
});

test("S6C17-6 the dead constants module is gone and nothing re-creates it", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "src/lib/constants.ts")), false,
    "src/lib/constants.ts offered `bank` and a stale region list; it is deleted");
  const importers = SRC.filter((f) => /lib\/constants/.test(read(f))).map((f) => path.relative(ROOT, f));
  assert.deepEqual(importers, [], "and nothing may import it again");
});

test("S6C17-7 editStudentAction is still the only route to public.update_student (S6-24)", () => {
  // Not a defect this cycle could fix: recorded so the missing edit screen cannot
  // be forgotten. If a page starts rendering it, this test is what you update —
  // and it should then assert that the form posts expected_updated_at (S6-10).
  const callers = SRC.filter((f) => /public\.update_student\(/.test(read(f))).map((f) => path.relative(ROOT, f));
  assert.deepEqual(callers, ["src/app/(app)/students/actions.ts"],
    "exactly one caller today; a second copy of the S6-10 stale-record guard would be worth knowing about");
  const rendered = SRC.filter((f) => /editStudentAction\b/.test(read(f)) && /\.tsx$/.test(f));
  assert.deepEqual(rendered, [], "nothing renders it yet — the gap in S6-24 is still open");
});
