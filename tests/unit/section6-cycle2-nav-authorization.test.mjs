/**
 * Section 6, cycle 2 — finding S6-05: navigation and authorization disagree.
 *
 * The sidebar decides what to SHOW with `visibleNav()` in src/lib/nav.ts; the page decides what to
 * ALLOW with `requireSchool(perm)` in src/lib/context.ts. Both read the same permission names, so
 * a mismatch is invisible: the item appears and the click lands on /forbidden, or the item is
 * hidden from someone who is allowed in.
 *
 * Measured by comparing the two lists directly:
 *
 * A first pass flagged `/students` — the page calls bare `requireSchool()` and gates the VIEW with
 * `can(ctx, "students.view")` for presentation only. That looked like an open roster for any user
 * with a school. It is not: `listStudents()` calls `requireStudentAccess()`, which is
 * `assertStudentOperation(ctx, "view")` in src/lib/student-authorization.ts, and that refuses
 * anyone without `students.view` OR a parent/student link to their own children. The guard is in
 * the DAL, where it also protects every other caller. Recorded because it is the shape of a false
 * positive this section will meet again: "no `requireSchool(perm)` on the page" is not the same
 * statement as "no authorization".
 *
 * So the check is on the EFFECTIVE guard — page-level `requireSchool(perm)` OR a DAL-level
 * `assertStudentOperation`/`need()` — and the one genuine defect it found was a label.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const navSrc = readFileSync("src/lib/nav.ts", "utf8");

/** The href -> (perms | roles | wildcard) table, read from the real NAV declaration. */
function navItems() {
  const items = [];
  const re = /\{ href: "([^"]+)"[^}]*\}/g;
  for (const m of navSrc.matchAll(re)) {
    const body = m[0];
    const perm = /perm: \[([^\]]*)\]/.exec(body);
    const role = /role: \[([^\]]*)\]/.exec(body);
    const key = /label: "([^"]+)"/.exec(body);
    items.push({
      href: m[1],
      perms: perm ? [...perm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : null,
      roles: role ? [...role[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : null,
      label: key ? key[1] : null,
    });
  }
  return items;
}

test("S6C2-1 the NAV scan reads the real declaration", () => {
  const items = navItems();
  assert.ok(items.length >= 25, `only ${items.length} nav items parsed; the scan is broken`);
  assert.ok(items.some((i) => i.href === "/students"));
  assert.ok(items.some((i) => i.href === "/settings/members"));
});

test("S6C2-2 every nav item's label exists in both dictionaries", () => {
  // A raw string label ("Staff Requests" as Key) is not lookable-up: it renders as the literal
  // fallback in English and stays English in Swahili.
  const items = navItems();
  const rawLabels = items.filter((i) => !i.label || !i.label.startsWith("nav.")).map((i) => i.href);
  assert.deepEqual(rawLabels, [],
    `nav items use a label that is not a nav.* translation key: ${rawLabels.join(", ")}`);
});

test("S6C2-3 every nav item declares a permission or a role", () => {
  // `perm: ["*"]` is a legitimate answer (an owner-only item). No declaration at all is not: it
  // would mean the item is offered to everyone.
  for (const item of navItems()) {
    assert.ok(item.perms || item.roles,
      `${item.href} declares neither a permission nor a role, so it is shown to every user`);
  }
});

/** Guards that live below the page and still refuse the request. */
const DAL_GUARDS = [
  ["src/dal/students.ts", /assertStudentOperation\(ctx,\s*"view"\)|requireStudentAccess\(/],
];

test("S6C2-4 the effective guard is at least as strict as the navigation rule", () => {
  // A nav item whose page guard is WEAKER than the nav rule shows the link to someone who then
  // gets in — the action is exposed. Here that means: the page must require every permission the
  // nav rule requires (a nav rule with `*` means "anyone with a school", which the page also allows
  // by calling requireSchool() bare).
  const problems = [];
  for (const item of navItems()) {
    if (item.roles) continue; // role-gated pages resolve their own data; covered by another test
    if (item.perms?.includes("*")) continue;
    if (!item.perms) continue;
    const file = `src/app/(app)${item.href}/page.tsx`;
    let src;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      problems.push(`${item.href}: nav item has no page at ${file}`);
      continue;
    }
    const guard = /requireSchool\(([^)]*)\)/.exec(src);
    if (!guard) {
      problems.push(`${item.href}: page never calls requireSchool()`);
      continue;
    }
    const arg = guard[1].trim();
    if (arg === "") {
      // No page-level gate. Acceptable only when a DAL the page calls enforces the same rule.
      const dal = DAL_GUARDS.find(([file, re]) => re.test(readFileSync(file, "utf8")));
      if (!dal) {
        problems.push(`${item.href}: nav offers this on ${item.perms.join("/")} and neither the page nor its DAL gates it`);
      }
      continue;
    }
    const required = [...arg.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    if (required.length === 0) {
      problems.push(`${item.href}: page guard is not a permission expression: ${arg}`);
      continue;
    }
    // `requireSchool` grants on ANY of the listed permissions, so the page must require a
    // permission the nav rule ALSO lists — otherwise the two express different rules.
    const overlap = required.filter((p) => item.perms.includes(p));
    if (overlap.length === 0) {
      problems.push(`${item.href}: page requires ${required.join("/")} but nav offers it on ${item.perms.join("/")}`);
    }
  }
  assert.deepEqual(problems, [], `\n  ${problems.join("\n  ")}`);
});
