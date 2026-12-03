import {expect,type Page} from "@playwright/test";
import pg from "pg";

export async function login(page:Page,email:string,password:string){
 await page.goto("/login");
 await page.locator('[name="email"]').fill(email);
 await page.locator('[name="password"]').fill(password);
 await page.getByRole("button",{name:/sign in/i}).click();
 await expect(page).toHaveURL(/\/(dashboard|join|platform|two-factor|security\/two-factor)/,{timeout:30_000});
}

export async function query<T extends pg.QueryResultRow=pg.QueryResultRow>(text:string,params:unknown[]=[]):Promise<T[]>{
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});
 await db.connect();
 try{return (await db.query<T>(text,params)).rows;}finally{await db.end();}
}

export async function schoolFixture(){
 const [row]=await query<{school_id:string;year_id:string;term_id:string;class_id:string;stream_id:string;subject_id:string;student_id:string;invoice_id:string}>(`
  select s.id school_id, ay.id year_id,t.id term_id,c.id class_id,st.id stream_id,su.id subject_id,p.id student_id,(select i.id from public.platform_subscription_invoices i where i.school_id=s.id and i.invoice_number='PSI-E2E-001') invoice_id
  from public.schools s join public.academic_years ay on ay.school_id=s.id and ay.name='E2E 2026'
  join public.terms t on t.school_id=s.id and t.name='E2E Term 1'
  join public.classes c on c.school_id=s.id and c.name='E2E Standard 1'
  join public.streams st on st.school_id=s.id and st.class_id=c.id and st.name='A'
  join public.subjects su on su.school_id=s.id and su.name='E2E Mathematics'
  join public.students p on p.school_id=s.id and p.first_name='Claim' and p.last_name='Child'
  where s.name='Browser Acceptance School'`);
 if(!row)throw new Error("missing browser school fixture");
 return row;
}
