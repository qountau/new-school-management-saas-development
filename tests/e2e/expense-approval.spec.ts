import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_PASSWORD,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

// The day is the SCHOOL's day, not the runner's UTC date: the database refuses a future date.
const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Dar_es_Salaam",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());

// S2-069: a bursar records, someone else approves. The browser must show exactly that.
test("a bursar's expense is a request until the headmaster approves it",async({browser})=>{
 const f=await schoolFixture();
 const tag=Date.now().toString(36);
 const [cat]=await query<{id:string}>("insert into public.expense_categories (school_id,name) values ($1,$2) returning id",[f.school_id,`Fuel ${tag}`]);

 // the accountant records it through the UI -- a request, not spending
 const acc=await browser.newPage();await login(acc,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await acc.goto("/finance/expenses");
 await acc.getByRole("button",{name:"Record expense",exact:true}).click();
 const dlg = acc.locator("dialog[open]");
 await dlg.getByLabel("Category").selectOption(cat.id);
 await dlg.getByLabel("Description").fill(`Generator diesel ${tag}`);
 await dlg.getByLabel(/Amount/).fill("45000");
 await dlg.getByLabel("Date").fill(today);
 await dlg.getByRole("button",{name:"Save",exact:true}).click();
 // the dialog closes only after the action succeeds, so this is the insert having landed
 await expect(dlg).toBeHidden();

 const [row]=await query<{id:string;status:string}>("select id,status from public.expenses where school_id=$1 and description=$2",[f.school_id,`Generator diesel ${tag}`]);
 expect(row.status,"recording must not book the spend").toBe("pending");

 // the accountant cannot approve it, and the page says so rather than hiding the reason
 await acc.reload();
 const accCard=acc.locator("tr",{hasText:`Generator diesel ${tag}`});
 await expect(accCard.getByText(/someone else must approve it/i)).toBeVisible();
 await expect(accCard.getByRole("button",{name:/^approve$/i})).toHaveCount(0);

 // the headmaster sees the request and approves it
 const head=await browser.newPage();await login(head,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);await head.goto("/finance/expenses");
 const card=head.locator("tr",{hasText:`Generator diesel ${tag}`});
 await expect(card).toBeVisible();
 await card.getByRole("button",{name:/^approve$/i}).click();
 const approveDlg = head.locator("dialog[open]");
 await expect(approveDlg).toContainText(`Generator diesel ${tag}`);
 await approveDlg.getByRole("button",{name:"Approve",exact:true}).click();
 await expect(approveDlg).toBeHidden();

 await expect.poll(async()=>{
   const [r]=await query<{status:string;approved_by:string|null}>("select status,approved_by from public.expenses where id=$1",[row.id]);
   return r.status;
 }).toBe("approved");
 const [after]=await query<{approved_by:string|null}>("select approved_by from public.expenses where id=$1",[row.id]);
 expect(after.approved_by,"the approver must be recorded").not.toBeNull();

 // and now it counts as spending
 const spent=Number((await query<{s:string}>("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved' and description=$2",[f.school_id,`Generator diesel ${tag}`]))[0].s);
 expect(spent).toBe(45000);
 await acc.close();await head.close();
});

// S2-072 F4: an approved expense had no way out. The Void button was rendered for the approver
// and every route behind it was refused, so a mis-approved expense stayed in the books forever.
// The correction is now a real path: the owner, a written reason, one transition approved->voided.
test("the owner corrects a mis-approved expense through the Void button",async({browser})=>{
 const f=await schoolFixture();
 const tag=Date.now().toString(36);
 const [cat]=await query<{id:string}>("insert into public.expense_categories (school_id,name) values ($1,$2) returning id",[f.school_id,`Correction ${tag}`]);
 // recorded by the accountant, never by the owner: the correction refuses the recorder
 const acc=await browser.newPage();await login(acc,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);
 await acc.goto("/finance/expenses");
 await acc.getByRole("button",{name:"Record expense",exact:true}).click();
 const recdlg=acc.locator("dialog[open]");
 await recdlg.getByLabel("Category").selectOption(cat.id);
 await recdlg.getByLabel("Description").fill(`Duplicate diesel ${tag}`);
 await recdlg.getByLabel(/Amount/).fill("15000");
 await recdlg.getByLabel("Date").fill(today);
 await recdlg.getByRole("button",{name:"Save",exact:true}).click();
 await expect(recdlg).toBeHidden();
 const [exp]=await query<{id:string}>("select id from public.expenses where school_id=$1 and description=$2",[f.school_id,`Duplicate diesel ${tag}`]);

 // the headmaster approves it, so it becomes real spending
 const head=await browser.newPage();await login(head,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);
 await head.goto("/finance/expenses");
 const headRow=head.locator("tr",{hasText:`Duplicate diesel ${tag}`});
 await headRow.getByRole("button",{name:/^approve$/i}).click();
 const approve=head.locator("dialog[open]");
 await approve.getByRole("button",{name:"Approve",exact:true}).click();
 await expect(approve).toBeHidden();
 await expect.poll(async()=>(await query<{status:string}>("select status from public.expenses where id=$1",[exp.id]))[0].status).toBe("approved");
 // the approver sees no correction control: that is the owner's permission, not the approver's
 await head.reload();
 await expect(head.locator("tr",{hasText:`Duplicate diesel ${tag}`}).getByRole("button",{name:/void expense/i})).toHaveCount(0);

 // the school owner corrects it, with a written reason
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);
 await owner.goto("/finance/expenses");
 const ownerRow=owner.locator("tr",{hasText:`Duplicate diesel ${tag}`});
 await ownerRow.getByRole("button",{name:/void expense/i}).click();
 const dlg=owner.locator("dialog[open]");
 await expect(dlg).toContainText(`Duplicate diesel ${tag}`);
 await dlg.getByLabel(/why is this being voided/i).fill("Duplicate entry, typed twice");
 await dlg.getByRole("button",{name:"Void expense",exact:true}).click();
 await expect(dlg).toBeHidden();

 await expect.poll(async()=>{
   const [r]=await query<{status:string;voided_by:string|null;void_reason:string|null}>(
     "select status,voided_by,void_reason from public.expenses where id=$1",[exp.id]);
   return `${r.status}|${r.voided_by !== null}|${r.void_reason}`;
 }).toBe("voided|true|Duplicate entry, typed twice");
 const [trail]=await query<{n:number}>("select count(*)::int n from public.audit_logs where school_id=$1 and action='expense.voided_after_approval' and entity_id=$2",[f.school_id,exp.id]);
 expect(trail.n,"the correction must be on the audit trail").toBe(1);
 const spent=Number((await query<{s:string}>("select coalesce(sum(amount),0)::text s from public.expenses where school_id=$1 and status='approved' and description=$2",[f.school_id,`Duplicate diesel ${tag}`]))[0].s);
 expect(spent,"voided spend must leave the books").toBe(0);
 await acc.close();await head.close();await owner.close();
});
