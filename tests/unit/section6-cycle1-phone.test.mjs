/**
 * Section 6, cycle 1 — finding S6-01.
 *
 * `normalizeTzPhone` is the single authority for Tanzanian numbers: `optPhone` in
 * src/lib/validation.ts calls it, and that schema guards every guardian, staff and school
 * mutation. There is no second implementation to disagree with it, so whatever it refuses is
 * simply never stored — the field is optional and the refusal is silent.
 *
 * MEASURED before the fix: `+255 (0) 712 345 678` and `00255712345678` both returned null. Those
 * are the two shapes a real user is most likely to type and a real handset is most likely to emit,
 * and both were dropped without a message.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { normalizeTzPhone, formatPhone } = await import("../../src/lib/format.ts");

test("S6C1-1 the formats people actually type all reach one E.164 value", () => {
  const same = [
    "0712345678",
    "0712 345 678",
    "0712-345-678",
    "(0712) 345 678",
    "+255712345678",
    "+255 712 345 678",
    "255712345678",
    "+255 (0) 712 345 678",   // country code AND trunk prefix
    "+2550712345678",
    "00255712345678",          // ITU international access prefix
    "+255.712.345.678",
  ];
  for (const input of same) {
    assert.equal(normalizeTzPhone(input), "+255712345678", `refused or mangled: ${input}`);
  }
});

test("S6C1-2 both mobile ranges are accepted, and every second digit of the range", () => {
  // Tanzanian mobiles are 06x and 07x. Dropping a valid prefix is the same silent loss as
  // dropping a whole format.
  for (const second of ["6", "7"]) {
    for (const third of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]) {
      const n = `0${second}${third}1234567`;
      assert.equal(normalizeTzPhone(n), `+255${second}${third}1234567`, `refused: ${n}`);
    }
  }
});

test("S6C1-3 anything that is not a Tanzanian mobile is refused", () => {
  const bad = [
    "", "   ", "abc", "07123456", "071234567890", "+25571234567",
    "0512345678",        // 05x is not a mobile range
    "0812345678",        // 08x is not a mobile range
    "+254712345678",     // Kenya
    "+255512345678",     // non-mobile
    "0712 345 678 ext 4",
    "+2557123456789",
  ];
  for (const input of bad) {
    assert.equal(normalizeTzPhone(input), null, `accepted something that is not a TZ mobile: ${input}`);
  }
});

test("S6C1-4 normalising is idempotent", () => {
  // The result of a normalise is written back into a form and normalised again on re-save.
  for (const input of ["0712345678", "+255 (0) 712 345 678", "00255712345678"]) {
    const once = normalizeTzPhone(input);
    assert.equal(normalizeTzPhone(once), once, `not idempotent for ${input}`);
  }
});

test("S6C1-5 formatting round-trips through the normaliser", () => {
  // formatPhone renders "+255 712 345 678"; if a user copies it back in, it must survive.
  const e164 = normalizeTzPhone("0712345678");
  const pretty = formatPhone(e164);
  assert.equal(pretty, "+255 712 345 678");
  assert.equal(normalizeTzPhone(pretty), e164, "the displayed form is not accepted as input");
});
