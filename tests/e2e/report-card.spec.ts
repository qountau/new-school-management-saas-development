import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_GUARDIAN_TOKEN,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

// FI-02 / Section 7 — the report card in a real browser.
//
// Walks the path the brief describes: open the student profile, click "View report card", see the
// marks, print. Also walks the paths it warns about: a teacher opening a pupil outside their
// classes, and a parent editing the URL to another family's child.

/**
 * A parent only reaches a pupil page after claiming the school's single-use invitation (an
 * unclaimed parent is redirected to /join), so this spec cannot assume another spec ran first.
 * The token is single-use: it is spent only when the guardian is still unlinked.
 */
async function signInAsParent(page:import("@playwright/test").Page){
 await login(page,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD);
 const [guardian]=await query<{user_id:string|null}>(`select g.user_id from public.guardians g
   join public.schools s on s.id=g.school_id
   where s.name='Browser Acceptance School' and g.email=$1`,[E2E_PARENT_EMAIL]);
 if(guardian?.user_id)return;
 await page.goto(`/claim?token=${E2E_GUARDIAN_TOKEN}`);
 await page.getByRole("button",{name:/link child/i}).click();
 await expect(page).toHaveURL(/\/dashboard/,{timeout:30_000});
}

test("owner opens the report card from the student profile, sees the marks, and print hides the shell",async({browser})=>{
 const f=await schoolFixture();
 const page=await browser.newPage();
 await login(page,E2E_EMAIL,E2E_PASSWORD);
 await page.goto(`/students/${f.student_id}`);

 // The button is on the profile and names the feature, not a permission.
 const view=page.getByRole("link",{name:/view report card/i});
 await expect(view).toBeVisible();
 await view.click();
 await expect(page).toHaveURL(new RegExp(`/students/${f.student_id}/report-card`));

 // The card shows the pupil, the class, the period and the mark that was seeded for them.
 await expect(page.getByRole("article")).toContainText("Claim Child");
 await expect(page.getByRole("article")).toContainText("E2E Standard 1");
 await expect(page.getByRole("article")).toContainText("E2E 2026");
 await expect(page.getByRole("article")).toContainText("E2E Term 1");
 const table=page.getByRole("table");
 await expect(table).toContainText("E2E Mathematics");
 await expect(table).toContainText("68");
 // Two pupils were assessed in this class, so the position is out of two and the cohort is stated.
 await expect(table).toContainText("1/2");
 await expect(page.getByRole("article")).toContainText("2 pupils were assessed");

 // Printing: the shell's sidebar and top bar are marked no-print, and the stylesheet hides them.
 await page.emulateMedia({media:"print"});
 await expect(page.locator("aside.sidebar")).toBeHidden();
 await expect(page.locator("header.no-print").first()).toBeHidden();
 await expect(page.getByRole("button",{name:/print report card/i})).toBeHidden();
 // The document itself survives the print stylesheet.
 await expect(page.getByRole("article")).toBeVisible();
 await expect(page.getByRole("table")).toContainText("E2E Mathematics");
 await page.emulateMedia({media:"screen"});
 await page.close();
});

test("a parent sees their child's card and cannot reach another family's child by editing the URL",async({browser})=>{
 const f=await schoolFixture();
 // A second family in the same school: a pupil who is not this parent's child.
 const [stranger]=await query<{id:string}>(`insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
   values($1,'Other','Family','male','2018-04-04') returning id`,[f.school_id]);
 await query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,stream_id) values($1,$2,$3,$4,$5)",
   [f.school_id,stranger.id,f.year_id,f.class_id,f.stream_id]);

 const page=await browser.newPage();
 await signInAsParent(page);
 await page.goto(`/students/${f.student_id}`);
 await page.getByRole("link",{name:/view report card/i}).click();
 await expect(page.getByRole("article")).toContainText("Claim Child");
 await expect(page.getByRole("article")).toContainText("E2E Mathematics");

 // Tampering: same school, another family's child. The database refuses before the page renders,
 // and the page does not confirm the pupil exists.
 await page.goto(`/students/${stranger.id}/report-card`);
 await expect(page.getByRole("article")).toHaveCount(0);
 await expect(page.getByText("E2E Mathematics")).toHaveCount(0);
 await expect(page.getByText(/not found/i)).toBeVisible();
 await page.close();
});

test("a teacher reaches only the pupils in assigned classes and is refused the rest",async({browser})=>{
 // MEASURED (CI run 48123132286): the last assertion in this test looked for the "View report card"
 // link on a page this test had not loaded — it navigated to `/students/<outsider>/report-card`
 // (the card itself, which the teacher is refused) and then looked for a link that only exists on
 // `/students/<outsider>` (the profile). The comment above it says the button must follow the
 // claim, which is a claim about the PROFILE page. Fixed here rather than by loosening the app.
 const f=await schoolFixture();
 // A pupil in a class the teacher is not assigned to.
 const klass=(await query<{id:string}>(`insert into public.classes(school_id,name,level_group,level_order) values($1,'E2E Standard 2','primary',2) returning id`,[f.school_id]))[0].id;
 const [outsider]=await query<{id:string}>(`insert into public.students(school_id,first_name,last_name,gender,date_of_birth)
   values($1,'Outside','Class','female','2018-05-05') returning id`,[f.school_id]);
 await query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id) values($1,$2,$3,$4)",[f.school_id,outsider.id,f.year_id,klass]);

 const teacher=await browser.newPage();
 await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);

 // Their own class: the card renders, including marks for a pupil they are not the class teacher of
 // but do teach (the assignment covers the class).
 await teacher.goto(`/students/${f.student_id}/report-card`);
 await expect(teacher.getByRole("article")).toContainText("Claim Child");
 await expect(teacher.getByRole("article")).toContainText("E2E Mathematics");

 // Another class: refused, and nothing from the card is on the page.
 await teacher.goto(`/students/${outsider.id}/report-card`);
 await expect(teacher.getByRole("article")).toHaveCount(0);
 await expect(teacher.getByText("E2E Mathematics")).toHaveCount(0);

 // The button follows the claim, not the permission: on a pupil in their class it is offered,
 // on a pupil in a class they do not teach it is not, even though they hold results.view.
 await teacher.goto(`/students/${f.student_id}`);
 {
  // If this fails, say WHAT the page was. "element(s) not found" does not distinguish a hidden
  // button from a refused page, a server error, or a language change — and each has a different
  // cause. The refusal copy is the discriminator: the card page renders it when it declines.
  const link = teacher.getByRole("link",{name:/view report card/i});
  if (!(await link.isVisible().catch(() => false))) {
   const full = (await teacher.locator("body").innerText()).replace(/\s+/g, " ");
   // The TAIL, not the head: an error message or a refusal appears where the content should have
   // been, and the head is the same navbar on every page.
   const body = full.length > 320 ? `…${full.slice(-320)}` : full;
   const links = (await teacher.getByRole("link").allInnerTexts()).map((s) => s.trim()).filter(Boolean).join(" | ");
   const paragraphs = await teacher.locator("article, main, p").count();
   // The markup, not the text: an element that renders empty is invisible to innerText but
   // obvious in the HTML (a skeleton, a null, or a tag cut short by a streamed error).
   const mainHtml = (await teacher.locator("main").first().innerHTML().catch(() => "")).replace(/\s+/g, " ").slice(-700);
   // Is the CLAIM the problem, or only the button? The card and the button answer the same
   // question from different code paths, so asking both distinguishes them.
   // Did the page settle? The shell is streamed first and the content replaces the Suspense
   // fallback; a request that never settles leaves exactly the body above. Ask, and wait.
   const settled = await teacher.waitForFunction(
    () => !document.querySelector('[aria-busy="true"]'),
    undefined,
    { timeout: 15_000 },
   ).then(() => true).catch(() => false);
   const card = await teacher.goto(`/students/${f.student_id}/report-card`).catch(() => null);
   const cardOk = card ? (await teacher.getByRole("article").count()) > 0 : false;
   // The card's own content tells us WHICH door answered: the card renders for a school-wide
   // caller and for a teacher of the class, and if only one of them yields the marks, the other
   // is being used — which is exactly what the button must predict.
   const cardText = cardOk ? (await teacher.getByRole("article").innerText()).replace(/\s+/g, " ").slice(0, 200) : "";
   throw new Error(
    `no "view report card" link on /students/${f.student_id} for the teacher.\n` +
    `  url: ${teacher.url()}\n  status-visible-blocks: ${paragraphs}\n  settled: ${settled}\n` +
    `  the card page itself renders an article: ${cardOk}\n  card: ${cardText}\n` +
    `  links: ${links}\n  body: ${body}\n  main-tail: ${mainHtml}`,
   );
  }
 }
 await teacher.goto(`/students/${outsider.id}`);
 await expect(teacher.getByRole("link",{name:/view report card/i})).toHaveCount(0);
 await teacher.close();
});
