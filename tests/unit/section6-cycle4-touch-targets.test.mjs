/**
 * Section 6, cycle 4 — finding S6-07, check D (mobile usability).
 *
 * Measured from the stylesheet rather than argued from a screenshot: `.btn` is 36px tall,
 * `.btn-sm` 32px, `.btn-icon` 36x36. WCAG 2.2 "Target Size (Minimum)" is 24px, which 36px clears;
 * the platform guidance for a thumb is 44px, which it does not. The buttons that matter are inside
 * forms a teacher is halfway through on a phone — "Submit attendance", "Save", a row's "Edit" — so
 * a missed tap loses an entry rather than merely annoying.
 *
 * The fix is a coarse-pointer media query, so the desktop density that the design established is
 * untouched. These tests read the SOURCE rules and, when a production build is present, the
 * COMPILED stylesheet — because a rule that Tailwind drops on the way through is not a rule.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync("src/app/globals.css", "utf8");

const compiledCss = () => {
  const dir = ".next/static/chunks";
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((f) => f.endsWith(".css"));
  return file ? readFileSync(`${dir}/${file}`, "utf8") : null;
};

test("S6C4-1 the touch-target floor is declared for coarse pointers only", () => {
  const block = /@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\s*\}/.exec(css);
  assert.ok(block, "no coarse-pointer block: every button stays 36px on a phone");
  const body = block[1];
  assert.match(body, /\.btn[^{]*\{[^}]*min-height:\s*44px/, ".btn does not reach 44px on touch");
  assert.match(body, /\.btn-icon[^{]*\{[^}]*min-width:\s*44px/, "icon buttons are narrower than 44px on touch");
  assert.match(body, /\.btn-sm[^{]*\{[^}]*min-height:\s*44px/, "small buttons stay 32px on touch");
});

test("S6C4-2 the established desktop density is unchanged", () => {
  // The redesign this section may not make would be raising every button to 44px everywhere.
  const base = /\.btn\s*\{([^}]*)\}/.exec(css);
  assert.ok(base, ".btn base rule is missing");
  assert.match(base[1], /h-9/, ".btn lost its 36px desktop height");
  assert.ok(!/min-height:\s*44px/.test(base[1]), ".btn was raised unconditionally, changing desktop density");
});

test("S6C4-3 the floor is 44px, not 40 or 48", () => {
  const block = /@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\s*\}/.exec(css)[1];
  const heights = [...block.matchAll(/min-height:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(heights.length > 0);
  for (const h of heights) assert.equal(h, 44, `a coarse-pointer target is ${h}px, not 44px`);
});

test("S6C4-4 the compiled stylesheet carries the rule", (t) => {
  const built = compiledCss();
  if (!built) {
    t.skip(); // No production build present; `npm run build` is part of the gate.
    return;
  }
  assert.match(built, /@media\s*\(pointer:\s*coarse\)/, "Tailwind dropped the coarse-pointer block");
  const idx = built.indexOf("@media (pointer:coarse)");
  const slice = built.slice(idx, idx + 200);
  assert.match(slice, /min-height:44px/, "the compiled rule lost its min-height");
  // The base rule must still win on a mouse: a bare `height` does not override `min-height`, but an
  // unconditional min-height would apply everywhere.
  assert.ok(!/\.btn\{[^}]*min-height:44px/.test(built), "the 44px floor leaked out of the media query");
});
