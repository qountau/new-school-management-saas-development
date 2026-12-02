import pg from "pg";
import {hashPassword} from "@better-auth/utils/password";
import {createHash,randomUUID} from "node:crypto";
import {E2E_EMAIL,E2E_GUARDIAN_TOKEN,E2E_JOINER_EMAIL,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD,E2E_REJECT_EMAIL,E2E_ROLE_PASSWORD,E2E_ROLE_USERS,E2E_SCHOOL} from "./fixture";

async function createIdentity(db:pg.Client,email:string,name:string,password:string){
 const id=randomUUID(),hash=await hashPassword(password);
 await db.query('insert into better_auth."user"(id,name,email,"emailVerified") values($1,$2,$3,true)',[id,name,email]);
 await db.query('insert into better_auth.account("accountId","providerId","userId",password) values($1,$2,$3,$4)',[id,"credential",id,hash]);
 await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)",[id,email,{full_name:name}]);
 return id;
}
export default async function setup(){
 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();
 try{
  const old=await db.query('select id from better_auth."user" where email=$1',[E2E_EMAIL]);
  if(old.rowCount)throw new Error("browser fixture requires a fresh disposable database");
  const id=randomUUID(),password=await hashPassword(E2E_PASSWORD);
  await db.query('insert into better_auth."user"(id,name,email,"emailVerified") values($1,$2,$3,true)',[id,"Browser Acceptance",E2E_EMAIL]);
  await db.query('insert into better_auth.account("accountId","providerId","userId",password) values($1,$2,$3,$4)',[id,"credential",id,password]);
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)",[id,E2E_EMAIL,{full_name:"Browser Acceptance"}]);
  await db.query("update public.system_settings set value='on' where key='self_service_school_registration'");
  await db.query("begin");await db.query("select set_config('request.jwt.claim.sub',$1,true)",[id]);const school=(await db.query("select public.register_school($1,$2,'primary') id",[E2E_SCHOOL,`browser-${id.slice(0,8)}`])).rows[0].id;await db.query("commit");
  await db.query("update public.school_settings set student_portal_enabled=true where school_id=$1",[school]);
  await createIdentity(db,E2E_JOINER_EMAIL,"Browser Joiner",E2E_ROLE_PASSWORD);
  await createIdentity(db,E2E_REJECT_EMAIL,"Browser Reject",E2E_ROLE_PASSWORD);
  for(const [role,email] of Object.entries(E2E_ROLE_USERS)){
   const roleUser=await createIdentity(db,email,`Browser ${role}`,E2E_ROLE_PASSWORD);
   if(role==="platform_admin"){
    await db.query("insert into public.platform_admins(user_id) values($1)",[roleUser]);
    continue;
   }
   const membership=randomUUID();
   await db.query("insert into public.school_memberships(id,school_id,user_id,status,created_by) values($1,$2,$3,'active',$4)",[membership,school,roleUser,id]);
   await db.query("insert into public.membership_roles(school_id,membership_id,role_id) select $1,$2,id from public.roles where school_id=$1 and key=$3",[school,membership,role]);
  }
  await db.query(`insert into public.platform_subscription_invoices
   (school_id,invoice_number,plan_key,billing_cycle,plan_name,unit_price,subtotal,total_amount,period_start,period_end,due_on)
   select $1,'PSI-E2E-001','standard','monthly',name,price_monthly,price_monthly,price_monthly,current_date,current_date+interval '1 month',current_date
   from public.subscription_plans where key='standard'`,[school]);
  const otherSchool=(await db.query("insert into public.schools(name,slug,school_type,created_by) values('Cross Tenant Browser School',$1,'primary',$2) returning id",[`cross-browser-${id.slice(0,8)}`,id])).rows[0].id;
  await db.query(`insert into public.platform_subscription_invoices
   (school_id,invoice_number,plan_key,billing_cycle,plan_name,unit_price,subtotal,total_amount,period_start,period_end,due_on)
   select $1,'PSI-E2E-CROSS','standard','monthly',name,price_monthly,price_monthly,price_monthly,current_date,current_date+interval '1 month',current_date
   from public.subscription_plans where key='standard'`,[otherSchool]);
  const parentId=randomUUID(),parentPassword=await hashPassword(E2E_PARENT_PASSWORD);
  await db.query('insert into better_auth."user"(id,name,email,"emailVerified") values($1,$2,$3,true)',[parentId,"Browser Parent",E2E_PARENT_EMAIL]);
  await db.query('insert into better_auth.account("accountId","providerId","userId",password) values($1,$2,$3,$4)',[parentId,"credential",parentId,parentPassword]);
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)",[parentId,E2E_PARENT_EMAIL,{full_name:"Browser Parent"}]);
  const studentUser=(await db.query('select id from better_auth."user" where email=$1',[E2E_ROLE_USERS.student])).rows[0].id;
  const student=(await db.query("insert into public.students(school_id,user_id,first_name,last_name,gender,date_of_birth) values($1,$2,'Claim','Child','female','2018-01-01') returning id",[school,studentUser])).rows[0].id;
  const guardian=(await db.query("insert into public.guardians(school_id,full_name,email) values($1,'Browser Parent',$2) returning id",[school,E2E_PARENT_EMAIL])).rows[0].id;
  await db.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[school,student,guardian]);
  await db.query("begin");await db.query("select set_config('request.jwt.claim.sub',$1,true)",[id]);await db.query("select public.create_guardian_invitation($1,$2,$3,14)",[guardian,student,createHash("sha256").update(E2E_GUARDIAN_TOKEN).digest("hex")]);await db.query("commit");
 }finally{await db.end();}
}
