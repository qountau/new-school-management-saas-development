import {expect,test} from "@playwright/test";
import {E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

test("headmaster publishes scoped announcement and queues guardian SMS",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.headmaster,E2E_ROLE_PASSWORD);await page.goto("/announcements");
 await page.getByRole("button",{name:/new announcement/i}).click();let d=page.getByRole("dialog");await d.getByLabel("Title").fill("E2E Safety Notice");await d.getByLabel("Message").fill("E2E gates close at four.");await d.getByLabel("Audience").selectOption("guardians");await d.getByRole("button",{name:/publish/i}).click();await expect(d).toBeHidden();await page.reload();await expect(page.getByText("E2E Safety Notice",{exact:true}).first()).toBeVisible();
 expect(await query("select status,audience from public.announcements where school_id=$1 and title=$2",[f.school_id,"E2E Safety Notice"])).toEqual([{status:"published",audience:"guardians"}]);
 await page.goto("/messages");await page.getByRole("button",{name:/compose/i}).click();d=page.getByRole("dialog");await d.getByLabel(/student/i).selectOption(f.student_id);await d.getByLabel("Subject").fill("E2E Pickup");await d.getByLabel("Message").fill("Pickup point changed.");await d.getByLabel("Channel").selectOption("sms");await d.getByRole("button",{name:/send/i}).click();await expect(d).toBeHidden();await page.reload();await expect(page.getByText("E2E Pickup",{exact:true})).toBeVisible();
 const outbox=await query<{status:string;phone:string}>("select o.status,g.phone from public.message_outbox o join public.guardians g on g.school_id=o.school_id and g.id=o.guardian_id where o.school_id=$1 and o.subject=$2",[f.school_id,"E2E Pickup"]);expect(outbox).toEqual([{status:"queued",phone:"+255700123456"}]);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto("/messages");await expect(teacher.getByRole("heading",{name:"Access denied"})).toBeVisible();await page.close();await teacher.close();
});

test("school member creates, replies to and resolves support ticket",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.receptionist,E2E_ROLE_PASSWORD);await page.goto("/support");await page.getByRole("button",{name:/new ticket/i}).click();let d=page.getByRole("dialog");await d.getByLabel("Subject").fill("E2E Printer issue");await d.getByLabel(/describe/i).fill("The admission printer is not responding.");await d.getByLabel("Category").selectOption("technical");await d.getByLabel("Priority").selectOption("normal");await d.getByRole("button",{name:/submit/i}).click();await expect(d).toBeHidden();await page.reload();await page.getByRole("link",{name:"E2E Printer issue"}).click();
 await page.getByLabel(/reply/i).fill("Restarted and verified the queue.");await page.getByRole("button",{name:/send reply/i}).click();await expect(page.getByText("Restarted and verified the queue.",{exact:true})).toBeVisible();await page.reload();await page.getByRole("button",{name:/mark resolved/i}).click();d=page.getByRole("dialog");await d.getByRole("button",{name:/mark resolved/i}).click();
 const rows=await query<{status:string;replies:number}>(`select t.status,(select count(*)::int from public.ticket_replies r where r.ticket_id=t.id) replies from public.support_tickets t where t.school_id=$1 and t.subject=$2`,[f.school_id,"E2E Printer issue"]);expect(rows).toEqual([{status:"resolved",replies:1}]);await page.reload();await expect(page.getByText(/resolved/i).first()).toBeVisible();await page.close();
});

test("authorized export is school scoped and unauthorized role is denied",async({browser})=>{
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);const response=await accountant.request.get("/api/export/students");expect(response.status()).toBe(200);const csv=await response.text();expect(csv).toContain("Claim");expect(csv).not.toContain("Cross Tenant Browser School");
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);const denied=await teacher.request.get("/api/export/students");expect(denied.status()).toBe(403);await accountant.close();await teacher.close();
});
