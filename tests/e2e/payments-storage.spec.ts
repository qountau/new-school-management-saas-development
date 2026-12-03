import {createHash} from "node:crypto";
import {expect,test} from "@playwright/test";
import {E2E_EMAIL,E2E_PASSWORD,E2E_ROLE_PASSWORD,E2E_ROLE_USERS} from "./fixture";
import {login,query,schoolFixture} from "./helpers";

const pdf=Buffer.from("%PDF-1.4 E2E private certificate\n");

async function financialCounts(schoolId:string){
 return (await query<{orders:number;payments:number;allocations:number;receipts:number;events:number;verifications:number}>(`
  select
   (select count(*)::int from public.gateway_orders where school_id=$1) orders,
   (select count(*)::int from public.payments where school_id=$1) payments,
   (select count(*)::int from public.payment_allocations where school_id=$1) allocations,
   (select count(*)::int from public.receipts where school_id=$1) receipts,
   (select count(*)::int from public.gateway_events where school_id=$1) events,
   (select count(*)::int from public.settlement_verifications where school_id=$1) verifications`,[schoolId]))[0];
}

test("private document upload, integrity confirmation, download and deletion use the real UI",async({browser})=>{
 const f=await schoolFixture();const page=await browser.newPage();await login(page,E2E_EMAIL,E2E_PASSWORD);await page.goto("/files");await page.getByRole("button",{name:/upload/i}).click();const d=page.getByRole("dialog");await d.getByLabel("Students").selectOption(f.student_id);await d.locator("#up-type").selectOption("birth_certificate");await d.locator("#up-file").setInputFiles({name:"e2e-certificate.pdf",mimeType:"application/pdf",buffer:pdf});await d.getByRole("button",{name:/upload/i}).click();await expect(d).toBeHidden({timeout:30_000});await page.reload();await expect(page.getByText("e2e-certificate.pdf",{exact:true})).toBeVisible();
 const [file]=await query<{id:string;storage_path:string;size_bytes:number;sha256:string;status:string}>("select id,storage_path,size_bytes,sha256,deletion_status status from public.uploaded_files where school_id=$1 and file_name=$2",[f.school_id,"e2e-certificate.pdf"]);expect(file).toEqual({id:expect.any(String),storage_path:expect.stringMatching(new RegExp(`^uploads/${f.school_id}/`)),size_bytes:pdf.length,sha256:createHash("sha256").update(pdf).digest("hex"),status:"active"});
 const response=await page.request.get(`/api/files/${file.id}`);expect(response.status()).toBe(200);expect(Buffer.from(await response.body())).toEqual(pdf);
 const accountant=await browser.newPage();await login(accountant,E2E_ROLE_USERS.accountant,E2E_ROLE_PASSWORD);await accountant.goto("/files");await expect(accountant.getByRole("heading",{name:"Access denied"})).toBeVisible();const denied=await accountant.request.get(`/api/files/${file.id}`,{maxRedirects:0});expect(denied.status()).toBe(307);expect(denied.headers().location).toMatch(/\/forbidden$/);
 const row=page.getByRole("row").filter({hasText:"e2e-certificate.pdf"});await row.getByRole("button",{name:/delete/i}).click();const remove=page.getByRole("dialog");await remove.getByRole("button",{name:/delete/i}).click();await expect(remove).toBeHidden();await expect.poll(async()=>await query("select deletion_status status,deletion_attempts attempts from public.uploaded_files where id=$1",[file.id])).toEqual([{status:"deleted",attempts:1}]);await page.reload();await expect(page.getByText("e2e-certificate.pdf",{exact:true})).toHaveCount(0);expect((await page.request.get(`/api/files/${file.id}`,{maxRedirects:0})).status()).toBe(404);expect(await query("select deletion_status status,deletion_attempts attempts from public.uploaded_files where id=$1",[file.id])).toEqual([{status:"deleted",attempts:1}]);await page.close();await accountant.close();
});

test("online payment boundaries never turn malformed or unauthorized requests into success",async({browser})=>{
 const f=await schoolFixture();const before=await financialCounts(f.school_id);
 const teacher=await browser.newPage();await login(teacher,E2E_ROLE_USERS.teacher,E2E_ROLE_PASSWORD);const unauthorized=await teacher.request.post("/api/payments/platform/checkout",{data:{school_id:f.school_id,invoice_id:f.invoice_id,phone:"0712345678",mno_provider:"Airtel"}});expect(unauthorized.status()).toBe(403);
 const owner=await browser.newPage();await login(owner,E2E_EMAIL,E2E_PASSWORD);const malformed=await owner.request.post("/api/payments/platform/checkout",{data:{school_id:f.school_id,invoice_id:"not-a-uuid",phone:"0712345678",mno_provider:"Airtel"}});expect(malformed.status()).toBe(400);
 const staleToken="stale-public-token-e2e-0001";const stale=await owner.request.get(`/api/payments/status/${staleToken}`);expect(stale.status()).toBe(404);expect(await query("select id from public.gateway_orders where public_token=$1",[staleToken])).toEqual([]);expect(await financialCounts(f.school_id)).toEqual(before);await teacher.close();await owner.close();
});
