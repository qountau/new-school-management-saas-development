import {expect,test} from "@playwright/test";
import {E2E_CROSS_SCHOOL,E2E_DUAL_EMAIL,E2E_ROLE_PASSWORD,E2E_SCHOOL} from "./fixture";
import {login} from "./helpers";

/**
 * Section 1 cycle R16 — the multi-school case, driven through the browser.
 *
 * The database suite proves the boundary in SQL. This proves it through the real UI against a
 * production build, which is where a different class of bug lives: a session that keeps the
 * previous school's permissions after a switch. The database can be perfectly scoped while the
 * application hands a stale context to the next page.
 *
 * The fixture gives one person `school_admin` in the acceptance school and `teacher` in the
 * cross-tenant school. The test asserts an authority that only the admin role carries: Staff
 * Requests, which is gated on `members.manage` and 403s for a teacher on direct navigation.
 */
/**
 * Switches school and then PROVES the switch happened.
 *
 * The first version clicked the menu item and waited for "networkidle", which is not evidence that
 * the server action ran: the assertion that failed afterwards could not distinguish "the switch did
 * not happen" from "the session kept the old school's permissions". Those are completely different
 * findings — one is a broken test, the other is a critical authorization defect — so the helper now
 * waits for the redirect the action performs and asserts the switcher shows the school asked for.
 */
const switchTo=async(page:import("@playwright/test").Page,name:string)=>{
  await page.getByRole("button",{name:/Switch school/i}).click();
  const item=page.getByRole("menuitem",{name:new RegExp(name)});
  await expect(item).toBeVisible();
  await Promise.all([page.waitForURL(/\/dashboard/,{timeout:30_000}),item.click()]);
  await expect(
    page.getByRole("button",{name:/Switch school/i}),
    `the switcher should now show ${name}; if it still shows the old school the switch itself failed`,
  ).toContainText(name);
};

test("a member of two schools keeps each school's authority separate, including after switching",async({browser})=>{
  const page=await browser.newPage();
  await login(page,E2E_DUAL_EMAIL,E2E_ROLE_PASSWORD);
  await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});

  // School A: school_admin. The admin-only surface must be reachable.
  await switchTo(page,E2E_SCHOOL);
  await page.goto("/settings/staff-requests");
  await expect(page.getByRole("heading",{name:/Staff Join Requests/i})).toBeVisible();
  await expect(page).not.toHaveURL(/\/forbidden/);

  // School B: teacher only. The same URL must now be refused. This is the assertion that fails if
  // the context is stale — the request would still carry A's permissions.
  await switchTo(page,E2E_CROSS_SCHOOL);
  await page.goto("/settings/staff-requests");
  await expect(page).toHaveURL(/\/forbidden/,{timeout:30_000});

  // Back to A: the authority must return, so the refusal above was the school and not a broken account.
  await switchTo(page,E2E_SCHOOL);
  await page.goto("/settings/staff-requests");
  await expect(page.getByRole("heading",{name:/Staff Join Requests/i})).toBeVisible();
  await page.close();
});

/**
 * NOTE — a browser test for "a forged school_id in the switch form" was drafted and REMOVED rather
 * than shipped. A Server Action is reachable only by its generated action id, so a test that simply
 * POSTs a form cannot reach `switchSchool` at all; the draft built the form, never submitted it,
 * and then asserted an unrelated page state. That is a test which passes without exercising the
 * behaviour it names — worse than no test, because it reports coverage it does not have.
 *
 * The guarantee is covered where it can be proven directly:
 *   - `tests/db/section1-cycle-r16-multi-school.test.mjs` R16-3/R16-6 (membership id and status)
 *   - `src/app/actions/session.ts` itself re-checks `ctx.schools` against the database, so a cookie
 *     naming a school the user does not belong to is ignored rather than honoured.
 */
