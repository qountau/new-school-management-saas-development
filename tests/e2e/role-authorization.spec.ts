import {expect,test,type Page} from "@playwright/test";
import pg from "pg";
import {E2E_EMAIL,E2E_JOINER_EMAIL,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD,E2E_REJECT_EMAIL,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";

async function login(page:Page,email:string,password:string){
 await page.goto("/login");
 await page.locator('[name="email"]').fill(email);
 await page.locator('[name="password"]').fill(password);
 await page.getByRole("button",{name:/sign in/i}).click();
 await expect(page).toHaveURL(/\/(dashboard|join|platform|two-factor|security\/two-factor)/,{timeout:30_000});
}

async function staffRequestEvidence(email:string){
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();try{return (await db.query(`
  select sr.id,sr.status,sr.rejection_reason,
    (select count(*)::int from public.school_memberships m where m.school_id=sr.school_id and m.user_id=sr.user_id) membership_count,
    (select array_agg(r.key order by r.key) from public.school_memberships m join public.membership_roles mr on mr.school_id=m.school_id and mr.membership_id=m.id join public.roles r on r.id=mr.role_id and r.school_id=mr.school_id where m.school_id=sr.school_id and m.user_id=sr.user_id) roles,
    (select count(*)::int from public.audit_logs a where a.school_id=sr.school_id and a.entity_id=sr.id::text and a.action='staff_registration.'||sr.status) audit_count
  from public.staff_registration_requests sr join auth.users u on u.id=sr.user_id where u.email=$1 order by sr.created_at desc limit 1`,[email])).rows[0]??null;}finally{await db.end();}
}

async function paymentFixture(){
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();
 try{
  const own=(await db.query("select s.id school_id,i.id invoice_id from public.schools s join public.platform_subscription_invoices i on i.school_id=s.id where s.name='Browser Acceptance School' and i.invoice_number='PSI-E2E-001'")).rows[0];
  const cross=(await db.query("select id invoice_id from public.platform_subscription_invoices where invoice_number='PSI-E2E-CROSS'")).rows[0];
  return {...own,cross_invoice_id:cross.invoice_id};
 }finally{await db.end();}
}

test("staff requests are pending, deduplicated, approved or rejected with a required reason",async({browser})=>{
 test.setTimeout(120_000);
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();// cycle R8 moved the capability out of public.schools into its own table
// (migration 20261203000043); this fixture connection is privileged, so it reads
// the table directly rather than through my_school_invite_code().
const code=(await db.query("select c.code from public.school_staff_invite_codes c join public.schools s on s.id=c.school_id where s.name='Browser Acceptance School'")).rows[0].code;await db.end();
 for(const [email,name] of [[E2E_JOINER_EMAIL,"Browser Joiner"],[E2E_REJECT_EMAIL,"Browser Reject"]]){const page=await browser.newPage();await login(page,email,E2E_ROLE_PASSWORD);await page.getByLabel("School invite code").fill(code);await page.getByLabel("Your full name").fill(name);await page.getByLabel("Role you are requesting").selectOption("teacher");await page.getByRole("button",{name:"Send request"}).click();await expect(page.getByText(/Request sent/)).toBeVisible();if(email===E2E_JOINER_EMAIL){await page.getByLabel("School invite code").fill(code);await page.getByLabel("Your full name").fill(name);await page.getByLabel("Role you are requesting").selectOption("teacher");await page.getByRole("button",{name:"Send request"}).click();await expect(page.getByText(/already pending/i)).toBeVisible();}await page.close();}
 const admin=await browser.newPage();await login(admin,E2E_EMAIL,E2E_PASSWORD);await admin.goto("/settings/staff-requests");
 const actionPosts:string[]=[];admin.on("request",request=>{if(request.method()==="POST")actionPosts.push(request.url());});
 let joiner=admin.getByRole("listitem").filter({hasText:"Browser Joiner"});await joiner.getByRole("button",{name:"Approve"}).click();await expect.poll(async()=>{const error=joiner.getByRole("alert");return await error.count()?await error.textContent():(await staffRequestEvidence(E2E_JOINER_EMAIL))?.status;},{timeout:30_000}).toBe("approved");
 expect(actionPosts.length).toBeGreaterThan(0);expect(await staffRequestEvidence(E2E_JOINER_EMAIL)).toMatchObject({status:"approved",membership_count:1,roles:["teacher"],audit_count:1});
 await admin.reload();joiner=admin.getByRole("listitem").filter({hasText:"Browser Joiner"});await expect(joiner).toHaveCount(0);
 const postsAfterApproval=actionPosts.length;
 const rejected=admin.getByRole("listitem").filter({hasText:"Browser Reject"});await rejected.getByText("Reject",{exact:true}).click();const reason=rejected.getByLabel("Rejection reason (required)");await expect(reason).toHaveAttribute("minlength","3");await expect(reason).toHaveAttribute("maxlength","300");await reason.fill("ab");await rejected.getByRole("button",{name:"Confirm reject"}).click();await expect(reason).toBeVisible();await reason.fill("Identity not verified");await rejected.getByRole("button",{name:"Confirm reject"}).click();await expect.poll(async()=>(await staffRequestEvidence(E2E_REJECT_EMAIL))?.status,{timeout:30_000}).toBe("rejected");expect(actionPosts.length).toBeGreaterThan(postsAfterApproval);expect(await staffRequestEvidence(E2E_REJECT_EMAIL)).toMatchObject({status:"rejected",rejection_reason:"Identity not verified",membership_count:0,roles:null,audit_count:1});await admin.reload();await expect(admin.getByRole("listitem").filter({hasText:"Browser Reject"})).toHaveCount(0);await admin.close();
 const approved=await browser.newPage();await login(approved,E2E_JOINER_EMAIL,E2E_ROLE_PASSWORD);await expect(approved).toHaveURL(/\/dashboard/);await approved.close();
});

test("members.manage controls Staff Requests navigation and direct route access",async({browser})=>{
 const admin=await browser.newPage();await login(admin,E2E_ROLE_USERS.school_admin,E2E_ROLE_PASSWORD);
 await expect(admin.getByRole("link",{name:"Staff Requests"})).toBeVisible();
 await admin.goto("/settings/staff-requests");await expect(admin.getByRole("heading",{name:"Staff Join Requests"})).toBeVisible();await admin.close();
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);
 await expect(teacher.getByRole("link",{name:"Staff Requests"})).toHaveCount(0);
 await teacher.goto("/settings/staff-requests");await expect(teacher).toHaveURL(/\/forbidden/);await teacher.close();
});

test("subscription remains readable while checkout is role gated",async({browser})=>{
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);await owner.goto("/subscription");
 await expect(owner.getByLabel("Phone number")).toBeVisible();await expect(owner.getByText(/authorized school administrator must complete/i)).toHaveCount(0);await owner.close();
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto("/subscription");
 await expect(teacher.getByText(/authorized school administrator must complete subscription payments/i)).toBeVisible();
 await expect(teacher.getByLabel("Phone number")).toHaveCount(0);await teacher.close();
});

test("platform checkout API rejects unauthorized, malformed and cross-tenant attempts",async({browser})=>{
 const fixture=await paymentFixture();
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);
 let response=await teacher.request.post("/api/payments/platform/checkout",{data:{school_id:fixture.school_id,invoice_id:fixture.invoice_id,phone:"0712345678",mno_provider:"Airtel"}});
 expect(response.status()).toBe(403);await teacher.close();
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);
 response=await owner.request.post("/api/payments/platform/checkout",{data:{school_id:fixture.school_id,invoice_id:"not-a-uuid",phone:"0712345678",mno_provider:"Airtel"}});expect(response.status()).toBe(400);
 response=await owner.request.post("/api/payments/platform/checkout",{data:{school_id:fixture.school_id,invoice_id:fixture.cross_invoice_id,phone:"0712345678",mno_provider:"Airtel"}});expect([403,404]).toContain(response.status());await owner.close();
});

test("guardian access revocation immediately removes and restores child visibility",async({browser})=>{
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();const fixture=(await db.query(`select st.id student_id,g.id guardian_id,sg.active from public.students st join public.student_guardians sg on sg.school_id=st.school_id and sg.student_id=st.id join public.guardians g on g.school_id=sg.school_id and g.id=sg.guardian_id where st.first_name='Claim' and st.last_name='Child' and g.email=$1`,[E2E_PARENT_EMAIL])).rows[0];await db.end();expect(fixture).toBeTruthy();
 const parent=await browser.newPage();await login(parent,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD);await parent.goto("/my-children");await expect(parent.getByText("Claim Child",{exact:false}).first()).toBeVisible();
 const admin=await browser.newPage();await login(admin,E2E_ROLE_USERS.school_admin,E2E_ROLE_PASSWORD);await admin.goto(`/students/${fixture.student_id}?tab=guardians`);const guardianRow=admin.getByRole("row").filter({hasText:"Browser Parent"});await guardianRow.getByRole("button",{name:"Revoke",exact:true}).click();let dialog=admin.getByRole("dialog");await dialog.getByRole("button",{name:"Revoke",exact:true}).click();await expect(dialog).toBeHidden();await admin.reload();await expect(guardianRow.getByText("Access revoked",{exact:true})).toBeVisible();
 await parent.reload();await expect(parent.getByText("Claim Child",{exact:false})).toHaveCount(0);const revokedDb=new pg.Client({connectionString:process.env.DATABASE_URL});await revokedDb.connect();expect((await revokedDb.query("select active from public.student_guardians where student_id=$1 and guardian_id=$2",[fixture.student_id,fixture.guardian_id])).rows[0].active).toBe(false);await revokedDb.end();
 await guardianRow.getByRole("button",{name:"Restore",exact:true}).click();dialog=admin.getByRole("dialog");await dialog.getByRole("button",{name:"Restore",exact:true}).click();await expect(dialog).toBeHidden();await parent.reload();await expect(parent.getByText("Claim Child",{exact:false}).first()).toBeVisible();await admin.close();await parent.close();
});

test("maintained role matrix enforces browser route boundaries",async({browser})=>{
 const expectations=[
  [E2E_EMAIL,E2E_PASSWORD,"/settings",true],
  [E2E_ROLE_USERS.school_admin,E2E_ROLE_PASSWORD,"/settings",true],
  [E2E_ROLE_USERS.school_admin,E2E_ROLE_PASSWORD,"/finance",false],
  [E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD,"/audit",true],
  [E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD,"/settings",false],
  [E2E_ROLE_USERS.academic_officer,E2E_ROLE_PASSWORD,"/exams",true],
  [E2E_ROLE_USERS.academic_officer,E2E_ROLE_PASSWORD,"/finance",false],
  [E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD,"/attendance",true],
  [E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD,"/finance",false],
  [E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD,"/finance",true],
  [E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD,"/attendance",false],
  [E2E_ROLE_USERS.receptionist,E2E_ROLE_PASSWORD,"/students/new",true],
  [E2E_ROLE_USERS.receptionist,E2E_ROLE_PASSWORD,"/finance",false],
  [E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,"/my-children",true],
  [E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,"/students",true],
  [E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,"/finance",false],
  [E2E_ROLE_USERS.student,E2E_ROLE_PASSWORD,"/dashboard",true],
  [E2E_ROLE_USERS.student,E2E_ROLE_PASSWORD,"/students",true],
  [E2E_ROLE_USERS.student,E2E_ROLE_PASSWORD,"/finance",false],
  [E2E_ROLE_USERS.platform_admin,E2E_ROLE_PASSWORD,"/security/two-factor",true],
 ] as const;
 for(const [email,password,path,allowed] of expectations){await test.step(`${email} ${allowed?"allows":"denies"} ${path}`,async()=>{
  const page=await browser.newPage();await login(page,email,password);await page.goto(path);
  if(allowed)await expect(page).toHaveURL(new RegExp(`${path.replaceAll("/","\\/")}(?:$|\\?)`));else await expect(page.getByRole("heading",{name:"Access denied"})).toBeVisible();
  if(path==="/students"&&(email===E2E_PARENT_EMAIL||email===E2E_ROLE_USERS.student)){await expect(page.getByText("Claim Child",{exact:false}).first()).toBeVisible();await expect(page.getByText("Amina Acceptance",{exact:false})).toHaveCount(0);}
  await page.close();
 });}
});
