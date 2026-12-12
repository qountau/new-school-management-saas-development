import {expect,test} from "@playwright/test";
import {E2E_CROSS_SCHOOL,E2E_DUAL_EMAIL,E2E_ROLE_PASSWORD,E2E_SCHOOL} from "./fixture";
import {login,query} from "./helpers";

/**
 * Section 1 cycle R16 — the multi-school boundary, driven through the browser.
 *
 * The database suite proves the row-level boundary in SQL. This proves the APPLICATION boundary:
 * `school_hint` is a cookie, so it is attacker-controlled input. The app accepts it only when the
 * database confirms an active membership, and it must then evaluate permissions for THAT school —
 * not for whichever school the person happens to hold more authority in.
 *
 * Deliberately does not use the switcher widget. The widget is a UI detail; the security property
 * is what the server does with the value. Forging the cookie directly is both the real attack and a
 * far more stable test — an earlier version failed three times on dropdown mechanics while the
 * boundary itself was never exercised.
 *
 * The fixture gives one person: school_admin in the acceptance school, teacher in the cross-tenant
 * school. `members.manage` — which Staff Requests requires — is true in the first and false in the
 * second, verified against the database before this file was written.
 */
const setSchoolHint=async(page:import("@playwright/test").Page,schoolId:string)=>{
  const url=new URL(page.url());
  await page.context().addCookies([{
    name:"school_hint", value:schoolId, domain:url.hostname, path:"/",
    httpOnly:true, secure:url.protocol==="https:", sameSite:"Lax",
  }]);
};

const schoolId=async(name:string)=>{
  const rows=await query<{id:string}>("select id from public.schools where name=$1",[name]);
  expect(rows.length,`fixture school "${name}" must exist`).toBe(1);
  return rows[0].id;
};

test("a member of two schools is scoped to the school the client asks for, not the one with more authority",async({browser})=>{
  const page=await browser.newPage();
  await login(page,E2E_DUAL_EMAIL,E2E_ROLE_PASSWORD);
  await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});

  // School A: school_admin. The admin-only surface must be reachable.
  await setSchoolHint(page,await schoolId(E2E_SCHOOL));
  await page.goto("/settings/staff-requests");
  await expect(page.getByRole("heading",{name:/Staff Join Requests/i})).toBeVisible();
  await expect(page).not.toHaveURL(/\/forbidden/);

  // School B: teacher only. Same URL, same account, different school -> must be refused. If the
  // application kept A's permissions while asked for B, this is where it shows.
  await setSchoolHint(page,await schoolId(E2E_CROSS_SCHOOL));
  await page.goto("/settings/staff-requests");
  await expect(
    page,
    "a teacher in school B must not inherit school A's members.manage",
  ).toHaveURL(/\/forbidden/,{timeout:30_000});

  // Back to A: the authority must return, so the refusal above was the school and not the account.
  await setSchoolHint(page,await schoolId(E2E_SCHOOL));
  await page.goto("/settings/staff-requests");
  await expect(page.getByRole("heading",{name:/Staff Join Requests/i})).toBeVisible();
  await page.close();
});

test("a forged school_hint resolves to a school the user belongs to, never to the forged id",async({browser})=>{
  // The plain attack: put a school id in the cookie for a school this account has no membership in.
  //
  // The correct behaviour is NOT a hard refusal — `getCtx` treats the hint as a hint, so an unknown
  // id falls back to a school the person genuinely belongs to. That is safe, and asserting "403"
  // here would have been asserting the wrong thing: an earlier draft of this test did exactly that
  // and would have failed on correct behaviour. What must never happen is the app becoming scoped to
  // the forged id, or losing its school entirely and rendering an undefined state.
  const page=await browser.newPage();
  await login(page,E2E_DUAL_EMAIL,E2E_ROLE_PASSWORD);
  await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});

  await setSchoolHint(page,"00000000-0000-4000-8000-000000000000");
  const response=await page.goto("/dashboard");
  expect(response?.status(),"an unknown school hint must not produce a server error").toBeLessThan(500);

  // The shell names the school in use. It must be one of this person's real schools.
  const shell=await page.getByRole("button",{name:/Switch school/i}).textContent();
  const named=[E2E_SCHOOL,E2E_CROSS_SCHOOL].filter((n)=>shell?.includes(n));
  expect(named.length,"the effective school must be one this account belongs to").toBeGreaterThan(0);
  await page.close();
});
