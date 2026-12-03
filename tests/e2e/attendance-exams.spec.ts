import {expect,test} from "@playwright/test";
import {E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

const today=new Date().toISOString().slice(0,10);

test("teacher submits attendance once and persisted status survives reload",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await page.goto(`/attendance/take?class=${f.class_id}&stream=${f.stream_id}&date=${today}`);
 const student=page.getByRole("listitem").filter({hasText:"Claim Child"});await student.locator("label").filter({hasText:"Absent"}).click();await page.getByRole("button",{name:/submit attendance/i}).click();await expect.poll(async()=>await query("select r.status from public.attendance_records r join public.attendance_sessions s on s.school_id=r.school_id and s.id=r.session_id where r.school_id=$1 and r.student_id=$2 and s.attendance_date=$3",[f.school_id,f.student_id,today])).toEqual([{status:"absent"}]);await page.reload();await expect(student.getByText("Absent",{exact:true})).toBeVisible();
 expect(await query("select r.status from public.attendance_records r join public.attendance_sessions s on s.school_id=r.school_id and s.id=r.session_id where r.school_id=$1 and r.student_id=$2 and s.attendance_date=$3",[f.school_id,f.student_id,today])).toEqual([{status:"absent"}]);
 await expect(page.getByRole("button",{name:/submit attendance/i})).toHaveCount(0);
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto(`/attendance/take?class=${f.class_id}&date=${today}`);await expect(accountant.getByRole("heading",{name:"Access denied"})).toBeVisible();
 await page.close();await accountant.close();
});

test("academic officer creates an exam and enters canonical marks",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_ROLE_USERS.academic_officer,E2E_ROLE_PASSWORD);await page.goto("/exams");
 await page.getByRole("button",{name:/add exam/i}).click();const dialog=page.getByRole("dialog");await dialog.getByLabel("Name").fill("E2E Browser Midterm");await dialog.getByLabel("Type").selectOption("midterm");await dialog.getByLabel("Held on").fill(today);await dialog.getByLabel(/maximum marks/i).fill("100");await dialog.getByRole("button",{name:"Save"}).click();await expect(dialog).toBeHidden();await page.reload();await expect(page.getByText("E2E Browser Midterm",{exact:true})).toBeVisible();
 const [exam]=await query<{id:string}>("select id from public.exams where school_id=$1 and name='E2E Browser Midterm'",[f.school_id]);expect(exam?.id).toBeTruthy();
 await page.goto(`/exams/entry?exam=${exam.id}&subject=${f.subject_id}`);const marks=page.getByLabel("Claim Child");await marks.fill("101");await page.getByRole("button",{name:/save marks/i}).click();await expect(marks).toBeVisible();expect(await query("select marks from public.exam_results where exam_id=$1 and student_id=$2",[exam.id,f.student_id])).toEqual([]);
 await marks.fill("78.5");await page.getByRole("button",{name:/save marks/i}).click();await expect(page.getByText(/marks saved/i)).toBeVisible();await page.reload();await expect(marks).toHaveValue("78.50");expect(await query("select marks::text marks from public.exam_results where exam_id=$1 and student_id=$2 and subject_id=$3",[exam.id,f.student_id,f.subject_id])).toEqual([{marks:"78.50"}]);
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto("/exams");await expect(accountant.getByRole("heading",{name:"Access denied"})).toBeVisible();
 await page.close();await accountant.close();
});
