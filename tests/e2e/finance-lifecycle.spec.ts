import {expect,test} from "@playwright/test";
import {E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

// S2-054: the day is the SCHOOL's day (its timezone), not the runner's UTC date -- the form
// caps at today and the database refuses a future date, so near midnight the two differ.
const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Dar_es_Salaam",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());

test("accountant records exact payment and invoice balance persists after reload",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await page.goto(`/finance/payments/new?student=${f.student_id}`);
 await page.getByLabel("Amount (TZS)").fill("25000.00");await page.getByLabel("Date received").fill(today);await page.getByLabel("Method").selectOption("cash");await page.getByLabel("Paid by").fill("E2E Parent");await page.getByRole("button",{name:/review payment/i}).click();const confirm=page.getByRole("dialog");await expect(confirm).toBeVisible();await confirm.getByRole("button",{name:"Record payment",exact:true}).click();await expect(page).toHaveURL(/\/finance\/payments\/[0-9a-f-]+/);await page.reload();await expect(page.getByText(/25,000/).first()).toBeVisible();
 const rows=await query<{amount:string;alloc:string}>(`select p.amount::text amount,coalesce(sum(pa.amount),0)::text alloc from public.payments p left join public.payment_allocations pa on pa.payment_id=p.id and pa.school_id=p.school_id where p.school_id=$1 and p.student_id=$2 and p.payer_name='E2E Parent' group by p.id,p.amount`,[f.school_id,f.student_id]);expect(rows).toEqual([{amount:"25000.00",alloc:"25000.00"}]);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto("/finance/payments/new");await expect(teacher.getByRole("heading",{name:"Access denied"})).toBeVisible();await page.close();await teacher.close();
});

test("partial payment updates balance and authorized reversal restores it",async({browser})=>{
 const f=await schoolFixture();const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);
 const before=(await query<{balance:string}>("select balance::text from public.invoice_balances where school_id=$1 and student_id=$2",[f.school_id,f.student_id]))[0].balance;
 await accountant.goto(`/finance/payments/new?student=${f.student_id}`);await accountant.getByLabel("Amount (TZS)").fill("15000.00");await accountant.getByLabel("Date received").fill(today);await accountant.getByLabel("Method").selectOption("cash");await accountant.getByLabel("Paid by").fill("E2E Partial Parent");await accountant.getByRole("button",{name:/review payment/i}).click();let d=accountant.getByRole("dialog");await d.getByRole("button",{name:"Record payment",exact:true}).click();await expect(accountant).toHaveURL(/\/finance\/payments\/[0-9a-f-]+/);const paymentUrl=accountant.url();
 const paid=(await query<{amount:string;allocated:string;balance:string}>(`select p.amount::text amount,coalesce(sum(pa.amount),0)::text allocated,b.balance::text balance from public.payments p join public.invoice_balances b on b.school_id=p.school_id and b.student_id=p.student_id left join public.payment_allocations pa on pa.school_id=p.school_id and pa.payment_id=p.id where p.school_id=$1 and p.payer_name='E2E Partial Parent' group by p.id,p.amount,b.balance`,[f.school_id]))[0];expect(paid.amount).toBe("15000.00");expect(paid.allocated).toBe("15000.00");expect(Number(paid.balance)).toBe(Number(before)-15000);
 const approver=await browser.newPage();await login(approver,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);await approver.goto(paymentUrl);await approver.getByRole("button",{name:/reverse payment/i}).click();d=approver.getByRole("dialog");await d.getByLabel("Type").selectOption("reversal");await d.getByLabel(/^Reason(?! for backdating)/).fill("E2E duplicate partial payment");await d.getByRole("button",{name:/reverse payment/i}).click();await expect(d).toBeHidden();
 const reversed=(await query<{status:string;balance:string;allocations:number;allocated:string;reason:string}>(`select p.status,b.balance::text balance,(select count(*)::int from public.payment_allocations pa where pa.school_id=p.school_id and pa.payment_id=p.id) allocations,(select sum(pa.amount)::text from public.payment_allocations pa where pa.school_id=p.school_id and pa.payment_id=p.id) allocated,pr.reason from public.payments p join public.invoice_balances b on b.school_id=p.school_id and b.student_id=p.student_id join public.payment_reversals pr on pr.school_id=p.school_id and pr.payment_id=p.id where p.school_id=$1 and p.payer_name='E2E Partial Parent'`,[f.school_id]))[0];expect(reversed).toEqual({status:"reversed",balance:before,allocations:1,allocated:"15000.00",reason:"E2E duplicate partial payment"});await accountant.close();await approver.close();
});

test("one browser-recorded payment allocates across multiple invoices",async({browser})=>{
 const f=await schoolFixture();const [extra]=await query<{id:string}>(`insert into public.invoices(school_id,invoice_number,student_id,academic_year_id,term_id,currency,issued_on,due_on,total_amount) values($1,$2,$3,$4,$5,'TZS',current_date-2,current_date-1,10000.00) returning id`,[f.school_id,`INV-E2E-SPLIT-${Date.now()}`,f.student_id,f.year_id,f.term_id]);
 const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await page.goto(`/finance/payments/new?student=${f.student_id}`);await page.getByLabel("Amount (TZS)").fill("20000.00");await page.getByLabel("Date received").fill(today);await page.getByLabel("Method").selectOption("cash");await page.getByLabel("Paid by").fill("E2E Split Parent");await page.getByRole("button",{name:/review payment/i}).click();await page.getByRole("dialog").getByRole("button",{name:"Record payment",exact:true}).click();await expect(page).toHaveURL(/\/finance\/payments\/[0-9a-f-]+/);
 const allocations=await query<{invoice_id:string;amount:string}>(`select pa.invoice_id,pa.amount::text amount from public.payments p join public.payment_allocations pa on pa.school_id=p.school_id and pa.payment_id=p.id where p.school_id=$1 and p.payer_name='E2E Split Parent' order by pa.invoice_id`,[f.school_id]);expect(allocations).toHaveLength(2);expect(allocations.reduce((sum,row)=>sum+Number(row.amount),0)).toBe(20000);expect(allocations).toContainEqual({invoice_id:extra.id,amount:"10000.00"});await page.close();
});

test("issued fee schedule is immutable through the visible fee-item action",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);const before=await query<{n:number;total:string}>(`select count(*)::int n,coalesce(sum(fi.amount),0)::text total from public.fee_items fi join public.fee_structures fs on fs.id=fi.fee_structure_id and fs.school_id=fi.school_id where fs.school_id=$1 and fs.name='E2E Standard Fees'`,[f.school_id]);await page.goto("/finance/fees");await page.getByRole("button",{name:"Add fee item",exact:true}).first().click();const d=page.getByRole("dialog");await d.getByLabel("Category").selectOption({label:"E2E Tuition"});await d.getByLabel(/Amount/).fill("9999.00");await d.getByRole("button",{name:"Save"}).click();await expect(d.getByRole("button",{name:"Save"})).toBeEnabled();await expect(d).toBeVisible();const after=await query<{n:number;total:string}>(`select count(*)::int n,coalesce(sum(fi.amount),0)::text total from public.fee_items fi join public.fee_structures fs on fs.id=fi.fee_structure_id and fs.school_id=fi.school_id where fs.school_id=$1 and fs.name='E2E Standard Fees'`,[f.school_id]);expect(after).toEqual(before);await page.close();
});

test("accountant creates and voids an expense with durable history",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await page.goto("/finance/expenses");
 await page.getByRole("button",{name:"Add category",exact:true}).click();let d=page.getByRole("dialog");await d.getByLabel("Name").fill("E2E Browser Utilities");await d.getByRole("button",{name:"Save"}).click();await expect(d).toBeHidden();
 await page.getByRole("button",{name:"Record expense",exact:true}).click();d=page.getByRole("dialog");await d.getByLabel("Category").selectOption({label:"E2E Browser Utilities"});await d.getByLabel("Description").fill("E2E generator fuel");await d.getByLabel("Vendor").fill("E2E Vendor");await d.getByLabel(/Amount/).fill("12345.67");await d.getByLabel(/^Date(?! received)/).fill(today);await d.getByRole("button",{name:"Save"}).click();await expect(d).toBeHidden();await page.reload();await expect(page.getByText("E2E generator fuel",{exact:true})).toBeVisible();
 expect(await query("select amount::text amount,status from public.expenses where school_id=$1 and description=$2",[f.school_id,"E2E generator fuel"])).toEqual([{amount:"12345.67",status:"recorded"}]);
 const row=page.getByRole("row").filter({hasText:"E2E generator fuel"});await row.getByRole("button",{name:/void expense/i}).click();d=page.getByRole("dialog");await d.getByLabel("Reason").fill("Duplicate supplier document");await d.getByRole("button",{name:/void expense/i}).click();await page.reload();expect(await query("select status from public.expenses where school_id=$1 and description=$2",[f.school_id,"E2E generator fuel"])).toEqual([{status:"voided"}]);await page.close();
});

// S2-056: the closed-month gate has to be usable, not just present. The accountant closes a
// past month; the headmaster -- and only the headmaster -- sees the reopen control, and the
// database refuses new money in that month until it is reopened.
test("accountant closes a month and only the headmaster can reopen it",async({browser})=>{
 const f=await schoolFixture();
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto("/finance/balances");
 await expect(accountant.getByRole("heading",{name:"Closed months"})).toBeVisible();
 await accountant.getByRole("button",{name:"Close a month"}).click();
 const close=accountant.getByRole("dialog");
 await close.getByLabel("Year").fill("2026");await close.getByLabel("Month (1-12)").fill("3");
 await close.getByLabel("Reason (5-300 characters)").fill("March signed off by the bursar");
 await close.getByRole("button",{name:"Save"}).click();
 await expect(accountant.getByText("2026-03")).toBeVisible();
 // the closing desk cannot reopen what it closed: no reopen control is rendered for it
 await expect(accountant.getByRole("button",{name:"Reopen"})).toHaveCount(0);
 const locked=await query<{status:string}>("select status from public.financial_periods where school_id=$1 and period_year=2026 and period_month=3",[f.school_id]);
 expect(locked).toEqual([{status:"closed"}]);

 const head=await browser.newPage();await login(head,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);await head.goto("/finance/balances");
 await expect(head.getByRole("heading",{name:"Closed months"})).toBeVisible();
 await head.getByRole("button",{name:"Reopen"}).click();
 const reopen=head.getByRole("dialog");
 await reopen.getByLabel("Reason (5-300 characters)").fill("March correction approved");
 await reopen.getByRole("button",{name:"Save"}).click();
 await expect(head.getByRole("button",{name:"Reopen"})).toHaveCount(0);
 expect(await query<{status:string}>("select status from public.financial_periods where school_id=$1 and period_year=2026 and period_month=3",[f.school_id])).toEqual([{status:"open"}]);
 await accountant.close();await head.close();
});

// S2-063: "refund required" is a request. The headmaster sees the completion form on the queue
// item; the accountant -- who may request it -- never does, and completing it records the
// provider reference that proves the money went back.
test("a refund-required charge can only be completed by the headmaster",async({browser})=>{
 const f=await schoolFixture();
 // the queue item is created explicitly so this test always runs: a conditionally skipped
 // assertion would prove nothing
 const [item]=await query<{id:string}>(`insert into public.unmatched_payments
   (domain,school_id,order_id,amount,currency,reason,status,seen_count,first_seen_at,last_seen_at,
    resolved_at,resolution_note,provider_amount,provider_currency,evidence_status,evidence_confirmed_at)
   values ('school_fee',$1,$2,10000,'TZS','late_after_closure','refund_required',1,now(),now(),
    now(),'parent asked for the money back',10000,'TZS','provider_confirmed',now())
   returning id`,[f.school_id,`pay999999-e2e${Date.now().toString(36).slice(-6)}`]).catch(async()=>{
     // the owner column is optional in this table version; retry without it
     return query<{id:string}>(`insert into public.unmatched_payments
       (domain,school_id,order_id,amount,currency,reason,status,seen_count,first_seen_at,last_seen_at,
        resolved_at,resolution_note,provider_amount,provider_currency,evidence_status,evidence_confirmed_at)
       values ('school_fee',$1,$2,10000,'TZS','late_after_closure','refund_required',1,now(),now(),
        now(),'parent asked for the money back',10000,'TZS','provider_confirmed',now())
       returning id`,[f.school_id,`pay999999-e2e${Date.now().toString(36).slice(-6)}`]);
   });
 const href=`/finance/unmatched-payments/${item.id}`;

 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto(href);
 // the accountant CAN read the queue, so this proves the fixture row and the URL are right; if
 // this fails the problem is the fixture, not the headmaster's permissions
 await expect(accountant.getByRole("heading",{name:/Review pay999999/})).toBeVisible();
 await expect(accountant.getByRole("button",{name:/confirm refund completed/i})).toHaveCount(0);

 const head=await browser.newPage();await login(head,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);await head.goto(href);
 // staged assertions: if the page did not render for the headmaster at all, say so here rather
 // than failing on the button and leaving the cause ambiguous
 expect(head.url()).toContain(`/finance/unmatched-payments/${item.id}`);
 await expect(head.getByRole("heading",{name:/Review pay999999/})).toBeVisible();
 await expect(head.getByText(/refund required/i).first()).toBeVisible();
 await expect(head.getByRole("button",{name:/confirm refund completed/i})).toBeVisible();
 await head.getByLabel("Provider refund reference").fill("E2E-MPESA-REF-1");
 await head.getByRole("button",{name:/confirm refund completed/i}).click();
 await expect(head.getByText(/E2E-MPESA-REF-1/)).toBeVisible();
 expect(await query<{refund_reference:string}>("select refund_reference from public.unmatched_payments where id=$1",[item.id]))
   .toEqual([{refund_reference:"E2E-MPESA-REF-1"}]);
 await accountant.close();await head.close();
});
