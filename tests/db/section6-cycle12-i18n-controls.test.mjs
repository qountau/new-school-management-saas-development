/**
 * Section 6, cycle 12 — untranslated controls and a control too narrow for its own labels (S6-17).
 *
 * Found by following cycle 11's lesson rather than by reading: ask the layout what it can show, and
 * check the labels are really translated.
 *
 * MEASURED. In `settings/members`, the per-row "change role" control was a 128px select (`w-32`)
 * holding translated role names, beside a hard-coded English "Update" button and a hard-coded
 * English "Change role..." placeholder. At 12px (the control's own `text-xs`), a label needs about
 * 6px per character plus the select's arrow and padding — so:
 *
 *   role.school_admin      "Msimamizi wa Shule"          18 chars  ~141px
 *   role.headmaster        "Headmaster / Headmistress"   25 chars  ~183px
 *
 * Both exceed 128px. A native `<option>` cannot wrap or ellipsise, so the label was clipped: the
 * two roles a user is most likely to hand out — school administrator and head teacher — were the
 * ones cut off, in English and in Swahili.
 *
 * The fix widens the control to `w-52` (208px) and translates its two strings (`mem.changeRole`,
 * `mem.update`). S6C12-1 checks the arithmetic for every role label in both languages, and S6C12-2
 * checks the labels are keys rather than prose.
 *
 * A rendered screenshot would still be needed to prove the pixels; that stays NOT VERIFIED.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { en } from "../../src/lib/i18n/en.ts";
import { sw } from "../../src/lib/i18n/sw.ts";

const MEMBERS_PAGE = "src/app/(app)/settings/members/page.tsx";

/** The role keys the page renders as options (copied from its own roleLabel allow-list). */
const ROLE_KEYS = [
  "school_owner", "headmaster", "school_admin", "academic_officer",
  "teacher", "accountant", "receptionist", "parent", "student",
];

/** ~6px per character at text-xs, plus the select arrow and horizontal padding. */
const px = (label) => label.length * 6 + 33;

const tailwindWidth = (cls) => {
  const m = cls.match(/\bw-(\d+)\b/);
  return m ? Number(m[1]) * 4 : null; // Tailwind spacing scale is 4px per step
};

test("S6C12-1 the change-role control is wide enough for its widest label, in both languages", () => {
  const src = fs.readFileSync(MEMBERS_PAGE, "utf8");
  const select = src.match(/<select name="role_id"[^>]*>/);
  assert.ok(select, "the change-role select must still exist");
  const width = tailwindWidth(select[0]);
  assert.ok(width, "the select must still pin a width, so this test measures something");

  for (const [lang, dict] of [["en", en], ["sw", sw]]) {
    for (const key of ROLE_KEYS) {
      const label = dict[`role.${key}`];
      assert.ok(label, `${lang} is missing role.${key}`);
      assert.ok(px(label) <= width,
        `${lang} role.${key} renders "${label}" (~${px(label)}px) in a ${width}px select: ` +
        `a native <option> cannot wrap, so it is clipped`);
    }
  }
});

test("S6C12-2 the change-role control has no hard-coded English left in it", () => {
  const src = fs.readFileSync(MEMBERS_PAGE, "utf8");
  // The whole ActionForm block for changing a role, from its opening tag to its closing tag.
  const start = src.indexOf('<ActionForm action={changeMemberRoleAction}');
  assert.ok(start > 0, "the change-role form must still exist");
  const block = src.slice(start, src.indexOf("</ActionForm>", start));

  for (const prose of ["Change role", ">Update<"]) {
    assert.ok(!block.includes(prose),
      `"${prose}" is hard-coded English in a control every member sees; it must be a t() key`);
  }
  // and the strings it uses instead must exist in both languages
  for (const key of ["mem.changeRole", "mem.update"]) {
    assert.ok(en[key] && sw[key], `${key} must exist in both dictionaries`);
  }
});

test("S6C12-3 every control with a pinned width is wide enough for the longest label it can show", () => {
  // A general guard, not a one-off: any <select> that pins w-<n> and renders t(...) options.
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = `${d}/${f.name}`;
      if (f.isDirectory()) walk(p);
      else if (p.endsWith(".tsx")) files.push(p);
    }
  };
  walk("src/app");

  const offenders = [];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    for (const line of src.split("\n")) {
      if (!/<select/.test(line)) continue;
      const width = tailwindWidth(line);
      if (!width) continue;
      // option labels built from a fixed list of keys on this line, e.g. t(`role.${x}`)
      for (const m of line.matchAll(/t\(\s*`([\w.]+)\.\$\{[^}]+\}`/g)) {
        const prefix = m[1];
        const labels = Object.keys(en).filter((k) => k.startsWith(`${prefix}.`)).map((k) => en[k]);
        if (!labels.length) continue;
        const longest = labels.reduce((a, b) => (px(b) > px(a) ? b : a));
        if (px(longest) > width) {
          offenders.push(`${file}: ${prefix}.* -> "${longest}" (~${px(longest)}px) in ${width}px`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [],
    "a pinned-width select clips its own option labels:\n  " + offenders.join("\n  "));
});
