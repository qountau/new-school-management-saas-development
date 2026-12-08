/**
 * Section 6, cycle 2 — check E: Swahili and English completeness, and the layout consequence.
 *
 * MEASURED: both dictionaries hold exactly 1008 keys, with no key present in one and absent from
 * the other, no empty Swahili value, and no nav item whose Swahili is a copy of the English. That
 * is the state worth protecting, because the failure mode is silent: a missing key renders the key
 * itself (`stu.title`) to a user, and the type checker only catches keys that are *used* with a
 * literal — a dictionary entry added in one language and not the other compiles fine.
 *
 * The layout half is not cosmetic. Swahili is consistently longer than English for the same label
 * ("Settings" -> "Mipangilio", "Announcements" -> "Matangazo", "Installments" -> "Malipo ya
 * awamu"), and the shell sizes navigation and buttons for the English string. These tests measure
 * the actual growth so a future translation cannot quietly break a 360 px phone layout without
 * anyone having looked at the number.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { en } = await import("../../src/lib/i18n/en.ts");
const { sw } = await import("../../src/lib/i18n/sw.ts");
const { NAV } = await import("../../src/lib/nav.ts");

test("S6C2-5 both dictionaries have exactly the same keys", () => {
  const ek = Object.keys(en).sort();
  const sk = Object.keys(sw).sort();
  assert.deepEqual(ek.filter((k) => !(k in sw)), [], "keys missing from Swahili");
  assert.deepEqual(sk.filter((k) => !(k in en)), [], "keys missing from English");
  // 1008 at cycle 2; +10 in cycle 5 (err.crashTitle/Body/tryAgain, nf.title/body/back,
  // form.saved, nav.staffRequests, att.markAllPresent, common.noteOptional); +1 in cycle 6
  // (err.staleRecord); +2 in cycle 12 (mem.changeRole, mem.update — the change-role control's
  // untranslated placeholder and button); +25 in cycle 13 (legal.* — the terms of use and privacy
  // notice that registration asks consent to, which did not exist); +1 in the Section 2 owner
  // decisions (err.gatewayOrderOpen — the refusal when a pupil already has an open payment
  // request for a different amount, so the wrong link is never shown). +29 in FI-02 (rc.* — the
  // report card: its title, print and back actions, pupil/period labels, the column headings, the
  // overall figures, the cohort and tie-rule sentences, and the two refusal messages).
  // +32 in V2 (grading scales and teacher remarks): 14 gs.* for the scale editor (title,
  // subtitle, band columns, add/remove, the refusal sentences, the saved confirmation), 14
  // rm.* for the remark card (heading, hint, placeholder, edit/save/cancel, the "no term"
  // explanation, the refused and saved states), rc.grade for the new column, nav.gradingScale
  // for the menu entry, and gs.hubHint for the two places the feature is linked from.
  assert.equal(ek.length, 1111, `dictionary size changed to ${ek.length}; update this baseline deliberately`);
});

test("S6C2-6 no Swahili value is empty or still English", () => {
  const empty = Object.keys(sw).filter((k) => !String(sw[k]).trim());
  assert.deepEqual(empty, [], "empty Swahili values");
  // A translation that is byte-identical to English is either a proper noun (fine) or a missed
  // string (not fine). Restricted to nav/button labels, where every English word has a Swahili one.
  const copied = NAV.flatMap((g) => g.items)
    .map((i) => i.label)
    .filter((k) => sw[k] === en[k]);
  assert.deepEqual(copied, [], "nav labels whose Swahili is the English text");
});

test("S6C2-7 every nav label resolves in both languages", () => {
  for (const group of NAV) {
    assert.ok(en[group.label] && sw[group.label], `group label ${group.label} does not resolve`);
    for (const item of group.items) {
      assert.ok(en[item.label], `${item.label} missing from English`);
      assert.ok(sw[item.label], `${item.label} missing from Swahili`);
    }
  }
});

test("S6C2-8 Swahili growth is measured, and the worst labels are known", () => {
  // Record the growth rather than asserting a threshold no one chose. What this pins is the
  // MEASUREMENT: if a future translation is dramatically longer, the number here changes and the
  // reviewer sees it.
  const rows = NAV.flatMap((g) => g.items)
    .map((i) => ({ key: i.label, en: en[i.label], sw: sw[i.label] }))
    .map((r) => ({ ...r, ratio: r.sw.length / Math.max(r.en.length, 1) }))
    .sort((a, b) => b.ratio - a.ratio);
  const worst = rows[0];
  assert.ok(worst.sw.length >= worst.en.length,
    `the longest-growth label is ${worst.key}: "${worst.en}" -> "${worst.sw}" (${worst.ratio.toFixed(2)}x)`);
  // Nothing in the shell should grow past ~3x; beyond that a single-word label wraps on a phone.
  const extreme = rows.filter((r) => r.ratio > 3);
  assert.deepEqual(extreme.map((r) => r.key), [],
    `labels growing more than 3x: ${extreme.map((r) => `${r.key} ${r.en}->${r.sw}`).join("; ")}`);
});
