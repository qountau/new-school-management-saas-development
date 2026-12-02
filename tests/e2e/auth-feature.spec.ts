import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_PASSWORD,E2E_SCHOOL} from "./fixture";

test("unauthenticated tenant routes redirect without leaking content",async({page})=>{await page.goto("/students");await expect(page).toHaveURL(/\/login/);await expect(page.getByRole("heading",{name:/welcome back/i})).toBeVisible();});

test("verified owner signs in, creates a school and persists an authorized student",async({page})=>{
 await page.goto("/login");await page.locator('[name="email"]').fill(E2E_EMAIL);await page.locator('[name="password"]').fill(E2E_PASSWORD);await page.getByRole("button",{name:/sign in/i}).click();await expect(page).toHaveURL(/\/join/);await page.goto("/onboarding");
 await page.locator('[name="name"]').fill(E2E_SCHOOL);await page.locator('[name="school_type"]').selectOption("primary");await page.locator('[name="slug"]').fill(`browser-${Date.now()}`);await page.locator('form:has([name="name"]) button[type="submit"]').click();if(!page.url().includes("/dashboard"))throw new Error(`onboarding did not persist: ${(await page.locator("body").innerText()).slice(-800)}`);
 await page.goto("/students/new");await page.locator('[name="first_name"]').fill("Amina");await page.locator('[name="last_name"]').fill("Acceptance");await page.locator('[name="gender"]').selectOption("female");await page.locator('[name="date_of_birth"]').fill("2015-06-15");await page.locator('form:has([name="first_name"]) button[type="submit"]').click();await expect(page).toHaveURL(/\/students\//);await expect(page.getByText("Amina Acceptance",{exact:false})).toBeVisible();
});
