import {expect,test} from "@playwright/test";
import {createOTP} from "@better-auth/utils/otp";
import {base32} from "@better-auth/utils/base32";
import {E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query} from "./helpers";

test("platform administrator enrolls real TOTP and invalid code cannot satisfy step-up",async({page})=>{
 await login(page,E2E_ROLE_USERS.platform_admin,E2E_ROLE_PASSWORD);await expect(page).toHaveURL(/\/security\/two-factor/);await page.locator('input[type="password"]').fill(E2E_ROLE_PASSWORD);
 const enabledResponse=page.waitForResponse(response=>response.url().includes("/api/auth/two-factor/enable")&&response.request().method()==="POST");await page.getByRole("button",{name:"Start enrollment"}).click();const enabled=await (await enabledResponse).json() as {totpURI:string;backupCodes:string[]};expect(enabled.backupCodes.length).toBeGreaterThan(1);await expect(page.getByAltText("Authenticator enrollment QR code")).toBeVisible();
 const input=page.locator('input[autocomplete="one-time-code"]');await input.fill("000000");await page.getByRole("button",{name:"Verify and continue"}).click();await expect(page.getByText("The authenticator code is invalid.")).toBeVisible();await expect(page).toHaveURL(/\/security\/two-factor/);
 const secret=new URL(enabled.totpURI).searchParams.get("secret");expect(secret).toBeTruthy();const code=await createOTP(base32.decode(secret!),{digits:6,period:30}).totp();await input.fill(code);await page.getByRole("button",{name:"Verify and continue"}).click();await expect(page).toHaveURL(/\/platform/,{timeout:30_000});await page.reload();await expect(page).toHaveURL(/\/platform/);
 const rows=await query<{enabled:boolean}>(`select t."userId" is not null enabled from better_auth."twoFactor" t join better_auth."user" u on u.id=t."userId" where u.email=$1`,[E2E_ROLE_USERS.platform_admin]);expect(rows).toEqual([{enabled:true}]);
});
