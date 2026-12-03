import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_PASSWORD,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

test("academic subject mutation persists, reloads and remains permission gated",async({browser})=>{
 const name="E2E Browser Science";
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);await owner.goto("/academics?tab=subjects");
 await owner.getByRole("button",{name:"Add subject",exact:true}).click();const dialog=owner.getByRole("dialog");await dialog.getByLabel("Name").fill(name);await dialog.getByLabel("Code").fill("E2E-SCI");await dialog.getByRole("button",{name:"Save"}).click();
 await expect(dialog).toBeHidden();await owner.reload();await expect(owner.getByText(name,{exact:true})).toBeVisible();
 const f=await schoolFixture();expect(await query("select name,code from public.subjects where school_id=$1 and name=$2",[f.school_id,name])).toEqual([{name,code:"E2E-SCI"}]);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto("/academics?tab=subjects");await expect(teacher.getByRole("button",{name:"Add subject",exact:true})).toHaveCount(0);
 await owner.close();await teacher.close();
});

test("timetable slot persists and duplicate conflict fails without a second row",async({browser})=>{
 const f=await schoolFixture();const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);await owner.goto(`/timetable?class=${f.class_id}`);
 const add=async()=>{await owner.getByRole("button",{name:/add lesson/i}).click();const d=owner.getByRole("dialog");await d.getByLabel("Class").selectOption(f.class_id);await d.getByLabel("Stream").selectOption(f.stream_id);await d.getByLabel("Day").selectOption("1");await d.getByLabel("Period").fill("2");await d.getByLabel("Subject").selectOption(f.subject_id);await d.getByLabel("Room").fill("E2E Room 4");await d.getByLabel("From").fill("09:00");await d.getByLabel("To").fill("09:40");await d.getByRole("button",{name:"Save"}).click();return d;};
 await add();await expect(owner.getByRole("table").getByText("E2E Mathematics",{exact:true})).toBeVisible();await owner.reload();await expect(owner.getByRole("table").getByText("E2E Mathematics",{exact:true})).toBeVisible();
 expect((await query("select room from public.timetable_slots where school_id=$1 and class_id=$2 and weekday=1 and period=2",[f.school_id,f.class_id]))).toEqual([{room:"E2E Room 4"}]);
 const duplicate=await add();await expect(duplicate.getByRole("alert")).toBeVisible();expect((await query<{n:number}>("select count(*)::int n from public.timetable_slots where school_id=$1 and class_id=$2 and weekday=1 and period=2",[f.school_id,f.class_id]))[0].n).toBe(1);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);await teacher.goto(`/timetable?class=${f.class_id}`);await expect(teacher.getByRole("button",{name:/add lesson/i})).toHaveCount(0);
 await owner.close();await teacher.close();
});
