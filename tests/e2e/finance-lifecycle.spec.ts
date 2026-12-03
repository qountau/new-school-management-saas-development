import {expect,test} from "@playwright/test";
import {E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

const today=new Date().toISOString().slice(0,10);

test("accountant records exact payment and invoice balance persists after reload",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await page.goto(`/finance/payments/new?student=${f.student_id}`);
 await page.getByLabel("Amount (TZS)").fill("25000.00");await page.getByLabel("Date received").fill(today);await page.getByLabel("Method").selectOption("cash");await page.getByLabel("Paid by").fill("E2E Parent");await page.getByRole("button",{name:/review payment/i}).click();const confirm=page.getByRole("dialog");await expect(confirm.getByText("25,000.00",{exact:false})).toBeVisible();await confirm.getByRole("button",{name:"Record payment",exact:true}).click();await expect(page).toHaveURL(/\/finance\/payments\/[0-9a-f-]+/);await page.reload();await expect(page.getByText(/25,000/).first()).toBeVisible();
 const rows=await query<{amount:string;alloc:string}>(`select p.amount::text amount,coalesce(sum(pa.amount),0)::text alloc from public.payments p left join public.payment_allocations pa on pa.payment_id=p.id and pa.school_id=p.school_id where p.school_id=$1 and p.student_id=$2 and p.payer_name='E2E Parent' group by p.id,p.amount`,[f.school_id,f.student_id]);expect(rows).toEqual([{amount:"25000.00",alloc:"25000.00"}]);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto("/finance/payments/new");await expect(teacher.getByRole("heading",{name:"Access denied"})).toBeVisible();await page.close();await teacher.close();
});

test("accountant creates and voids an expense with durable history",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await page.goto("/finance/expenses");
 await page.getByRole("button",{name:/add expense category/i}).click();let d=page.getByRole("dialog");await d.getByLabel("Name").fill("E2E Browser Utilities");await d.getByRole("button",{name:"Save"}).click();await expect(d).toBeHidden();
 await page.getByRole("button",{name:/add expense$/i}).click();d=page.getByRole("dialog");await d.getByLabel("Category").selectOption({label:"E2E Browser Utilities"});await d.getByLabel("Description").fill("E2E generator fuel");await d.getByLabel("Vendor").fill("E2E Vendor");await d.getByLabel(/Amount/).fill("12345.67");await d.getByLabel("Date").fill(today);await d.getByRole("button",{name:"Save"}).click();await expect(d).toBeHidden();await page.reload();await expect(page.getByText("E2E generator fuel",{exact:true})).toBeVisible();
 expect(await query("select amount::text amount,status from public.expenses where school_id=$1 and description=$2",[f.school_id,"E2E generator fuel"])).toEqual([{amount:"12345.67",status:"recorded"}]);
 const row=page.getByRole("row").filter({hasText:"E2E generator fuel"});await row.getByRole("button",{name:/void expense/i}).click();d=page.getByRole("dialog");await d.getByLabel("Reason").fill("Duplicate supplier document");await d.getByRole("button",{name:/void expense/i}).click();await page.reload();expect(await query("select status from public.expenses where school_id=$1 and description=$2",[f.school_id,"E2E generator fuel"])).toEqual([{status:"voided"}]);await page.close();
});
