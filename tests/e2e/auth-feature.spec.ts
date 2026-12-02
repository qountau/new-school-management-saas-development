import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_GUARDIAN_TOKEN,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD} from "./fixture";

test("unauthenticated tenant routes redirect without leaking content",async({page})=>{await page.goto("/students");await expect(page).toHaveURL(/\/login/);await expect(page.getByRole("heading",{name:/welcome back/i})).toBeVisible();});

test("verified owner signs in and persists an authorized student",async({page})=>{
 await page.goto("/login");await page.locator('[name="email"]').fill(E2E_EMAIL);await page.locator('[name="password"]').fill(E2E_PASSWORD);await page.getByRole("button",{name:/sign in/i}).click();await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});
 await page.goto("/students/new");await page.locator('[name="first_name"]').fill("Amina");await page.locator('[name="last_name"]').fill("Acceptance");await page.locator('[name="gender"]').selectOption("female");await page.locator('[name="date_of_birth"]').fill("2015-06-15");await page.locator('form:has([name="first_name"]) button[type="submit"]').click();await expect(page).toHaveURL(/\/students\//);await expect(page.getByText("Amina Acceptance",{exact:false})).toBeVisible();
});

test("guardian claim succeeds and redirects instead of returning a framework error",async({page})=>{
 await page.goto("/login");await page.locator('[name="email"]').fill(E2E_PARENT_EMAIL);await page.locator('[name="password"]').fill(E2E_PARENT_PASSWORD);await page.getByRole("button",{name:/sign in/i}).click();await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});
 await page.goto(`/claim?token=${E2E_GUARDIAN_TOKEN}`);await page.getByRole("button",{name:/link child/i}).click();await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});await expect(page.getByText(/claim child/i)).toHaveCount(0);
});
