// S2-034: the platform checkout route must not pick a provider environment by
// default.
//
// PAY-003 fixed exactly this defect in src/lib/payments/platform-settlement.ts:
// "Platform payment configuration silently selected sandbox when
// PLATFORM_AZAMPAY_ENVIRONMENT was absent." The same expression survived in
// src/app/api/payments/platform/checkout/route.ts, which resolves its own
// provider config inline instead of sharing the settlement module's.
//
// The consequence is not cosmetic. "sandbox" and "production" are different
// hosts (see azampay/config.ts HOSTS). An operator who deploys real credentials
// and forgets PLATFORM_AZAMPAY_ENVIRONMENT does not get a refusal: the route
// silently initiates a checkout against the sandbox host, the provider never
// collects money, and the subscription invoice stays unpaid while the school is
// told a payment was started. The safe direction is to refuse.
//
// These tests are static-source assertions, deliberately: importing the route
// would execute a Next.js server module and read the real environment, so the
// only honest unit-level check is that no implicit default exists in the
// source at all. Behavioural settlement correctness is covered by
// tests/db/platform-settlement.test.mjs and tests/db/section2-*.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

function files(root) {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const sources = files("src").filter((path) => /\.(?:ts|tsx|js|mjs)$/.test(path));

function read(path) {
  return readFileSync(path, "utf8");
}

/**
 * Strip comments before scanning. A comment that documents the old defect
 * ("previously did `X ?? "sandbox"`") must not read as the defect itself, or the
 * only way to keep this test green would be to stop explaining the fix.
 * Line comments are removed only when `//` is not inside a string, which is
 * adequate here because the pattern being searched for never lives in a string.
 */
function code(path) {
  return read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

test("no deployed source defaults the platform AzamPay environment", () => {
  const offenders = [];
  for (const path of sources) {
    const source = code(path);
    // Any `${...PLATFORM_AZAMPAY_ENVIRONMENT...} ?? "<literal>"` — or `||` — on the
    // same expression selects an environment without being told to. Comparisons
    // such as `value !== "sandbox"` are the opposite (they reject), so the
    // pattern is anchored to the coalescing operators and the optional
    // `.trim().toLowerCase()` accessors, never to a bare literal nearby.
    const fallback = /PLATFORM_AZAMPAY_ENVIRONMENT(?:\?\.)?(?:trim\(\))?(?:\.toLowerCase\(\))?\s*(\?\?|\|\|)\s*["'][^"']+["']/;
    if (fallback.test(source)) {
      offenders.push(path);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `these files select a provider environment by default: ${offenders.join(", ")}`,
  );
});

test("the platform checkout route resolves the environment strictly", () => {
  const source = code("src/app/api/payments/platform/checkout/route.ts");
  assert.doesNotMatch(
    source,
    /PLATFORM_AZAMPAY_ENVIRONMENT\s*\?\?\s*["']sandbox["']/,
    "an absent PLATFORM_AZAMPAY_ENVIRONMENT must not become sandbox",
  );
  // It must go through the explicit-enum resolver rather than casting a string.
  assert.match(
    source,
    /platformAzamPayEnvironment|PLATFORM_AZAMPAY_ENVIRONMENT\?\.trim\(\)\.toLowerCase\(\)/,
    "the route must read the environment explicitly, not cast process.env",
  );
});

test("both platform provider-config call sites agree on the same rule", () => {
  const settlement = code("src/lib/payments/platform-settlement.ts");
  const checkout = code("src/app/api/payments/platform/checkout/route.ts");
  // The settlement module is the established authority: absent or unusual
  // values yield no config at all.
  assert.match(settlement, /environment !== "sandbox" && environment !== "production"/);
  // The checkout route must not reintroduce a laxer rule of its own.
  assert.doesNotMatch(checkout, /as\s+"sandbox"\s*\|\s*"production"/, "a bare cast asserts a value it never validated");
});
