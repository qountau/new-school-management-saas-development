import {createHash} from "node:crypto";
import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_PASSWORD,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

const pdf=Buffer.from("%PDF-1.4 E2E private certificate\n");

test("private document upload, integrity confirmation, download and deletion use the real UI",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_EMAIL,E2E_PASSWORD);await page.goto("/files");await page.getByRole("button",{name:/upload/i}).click();const d=page.getByRole("dialog");await d.getByLabel("Students").selectOption(f.student_id);await d.locator("#up-type").selectOption("birth_certificate");await d.getByLabel(/file/i).setInputFiles({name:"e2e-certificate.pdf",mimeType:"application/pdf",buffer:pdf});await d.getByRole("button",{name:/upload/i}).click();await expect(d).toBeHidden({timeout:30_000});await page.reload();await expect(page.getByText("e2e-certificate.pdf",{exact:true})).toBeVisible();
 const [file]=await query<{id:string;size_bytes:number;sha256:string;status:string}>("select id,size_bytes,sha256,deletion_status status from public.uploaded_files where school_id=$1 and file_name=$2",[f.school_id,"e2e-certificate.pdf"]);expect(file).toEqual({id:expect.any(String),size_bytes:pdf.length,sha256:createHash("sha256").update(pdf).digest("hex"),status:"active"});
 const response=await page.request.get(`/api/files/${file.id}`);expect(response.status()).toBe(200);expect(Buffer.from(await response.body())).toEqual(pdf);
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto("/files");await expect(accountant.getByRole("heading",{name:"Access denied"})).toBeVisible();expect((await accountant.request.get(`/api/files/${file.id}`)).status()).toBe(404);
 const row=page.getByRole("row").filter({hasText:"e2e-certificate.pdf"});await row.getByRole("button",{name:/delete/i}).click();const remove=page.getByRole("dialog");await remove.getByRole("button",{name:/delete/i}).click();await page.reload();await expect(page.getByText("e2e-certificate.pdf",{exact:true})).toHaveCount(0);expect(await query("select id from public.uploaded_files where id=$1",[file.id])).toEqual([]);await page.close();await accountant.close();
});

test("online payment boundaries never turn malformed or unauthorized requests into success",async({browser})=>{
 const f=await schoolFixture();const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);const unauthorized=await teacher.request.post("/api/payments/platform/checkout",{data:{school_id:f.school_id,invoice_id:f.invoice_id,phone:"0712345678",mno_provider:"Airtel"}});expect(unauthorized.status()).toBe(403);
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);const malformed=await owner.request.post("/api/payments/platform/checkout",{data:{school_id:f.school_id,invoice_id:"not-a-uuid",phone:"0712345678",mno_provider:"Airtel"}});expect(malformed.status()).toBe(400);const stale=await owner.request.get("/api/payments/status/not-a-valid-token");expect([400,404]).toContain(stale.status());expect((await query<{n:number}>("select count(*)::int n from public.payments where school_id=$1 and gateway_reference='not-a-valid-token'",[f.school_id]))[0].n).toBe(0);await teacher.close();await owner.close();
});
