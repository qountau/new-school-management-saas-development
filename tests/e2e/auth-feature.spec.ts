import {expect,test} from "@playwright/test";
import pg from "pg";
import {E2E_EMAIL,E2E_GUARDIAN_TOKEN,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD} from "./fixture";

test("unauthenticated tenant routes redirect without leaking content",async({page})=>{await page.goto("/students");await expect(page).toHaveURL(/\/login/);await expect(page.getByRole("heading",{name:/welcome back/i})).toBeVisible();});

test("verified owner signs in and persists an authorized student",async({page})=>{
 await page.goto("/login");await page.locator('[name="email"]').fill(E2E_EMAIL);await page.locator('[name="password"]').fill(E2E_PASSWORD);await page.getByRole("button",{name:/sign in/i}).click();await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});
 const production=process.env.PLAYWRIGHT_SERVER_MODE!=="development";
 expect(new URL(page.url()).protocol).toBe(production?"https:":"http:");
 const sessionCookies=(await page.context().cookies()).filter(cookie=>cookie.name.includes("shuledesk"));
 expect(sessionCookies.length).toBeGreaterThan(0);
 if(production)expect(sessionCookies.every(cookie=>cookie.secure)).toBe(true);
 await page.goto("/students/new");await page.locator('[name="first_name"]').fill("Amina");await page.locator('[name="last_name"]').fill("Acceptance");await page.locator('[name="gender"]').selectOption("female");await page.locator('[name="date_of_birth"]').fill("2015-06-15");await page.locator('form:has([name="first_name"]) button[type="submit"]').click();await expect(page).toHaveURL(/\/students\//);await expect(page.getByRole("heading",{name:"Amina Acceptance",exact:true})).toBeVisible();
});

test("guardian claim succeeds and redirects instead of returning a framework error",async({page})=>{
 await page.goto("/login");await page.locator('[name="email"]').fill(E2E_PARENT_EMAIL);await page.locator('[name="password"]').fill(E2E_PARENT_PASSWORD);await page.getByRole("button",{name:/sign in/i}).click();await expect(page).toHaveURL(/\/join/,{timeout:30_000});
 await page.goto(`/claim?token=${E2E_GUARDIAN_TOKEN}`);await page.getByRole("button",{name:/link child/i}).click();await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});await page.reload();await expect(page).toHaveURL(/\/dashboard/);
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();try{const linked=(await db.query("select g.user_id is not null linked,m.status,r.key from public.guardians g join auth.users u on u.id=g.user_id join public.school_memberships m on m.user_id=u.id and m.school_id=g.school_id join public.membership_roles mr on mr.membership_id=m.id and mr.school_id=m.school_id join public.roles r on r.id=mr.role_id where u.email=$1",[E2E_PARENT_EMAIL])).rows;expect(linked).toEqual([{linked:true,status:"active",key:"parent"}]);}finally{await db.end();}
});
