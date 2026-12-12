import pg from "pg";
import {hashPassword} from "@better-auth/utils/password";
import {createHash,randomUUID} from "node:crypto";
import {E2E_CROSS_OWNER_EMAIL,E2E_CROSS_SCHOOL,E2E_DUAL_EMAIL,E2E_EMAIL,E2E_GUARDIAN_TOKEN,E2E_JOINER_EMAIL,E2E_PARENT_EMAIL,E2E_PARENT_PASSWORD,E2E_PASSWORD,E2E_REJECT_EMAIL,E2E_ROLE_PASSWORD,E2E_ROLE_USERS,E2E_SCHOOL} from "./fixture";

/**
 * Idempotent: global-setup can run against a database that already has these identities (a rerun,
 * or a fixture left by an earlier run). A second insert would violate the unique email and abort
 * setup, so an existing identity is corrected in place and its id returned.
 */
async function createIdentity(db:pg.Client,email:string,name:string,password:string){
 const id=randomUUID(),hash=await hashPassword(password);
 const existing=(await db.query('select id from better_auth."user" where email=$1',[email])).rows[0];
 if(existing){
  await db.query('update better_auth."user" set name=$2,"emailVerified"=true where id=$1',[existing.id,name]);
  await db.query('insert into better_auth.account("accountId","providerId","userId",password) values($1,$2,$1,$3) on conflict ("providerId","accountId") do update set password=excluded.password',[existing.id,"credential",hash]).catch(async()=>{
   await db.query('update better_auth.account set password=$2 where "userId"=$1 and "providerId"=\'credential\'',[existing.id,hash]);
  });
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3) on conflict (id) do update set email=excluded.email,raw_user_meta_data=excluded.raw_user_meta_data",[existing.id,email,{full_name:name}]);
  return existing.id;
 }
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
  // Created through the documented path, not with a raw INSERT. `create_default_roles` is what
  // gives a school its role catalogue; a school inserted directly has no roles, so
  // `membership_roles` can select nothing and the membership ends up with NO permissions at all.
  // Found the hard way: the first version of the multi-school browser test failed because the
  // fixture left this person role-less in school B, so they were refused everything there and the
  // test could not tell "the boundary works" from "the fixture is broken".
  // Created through the documented path, not with a raw INSERT. `platform_create_school` calls
  // `create_default_roles`, which is what gives a school its role catalogue; a school inserted
  // directly has no roles, so `membership_roles` selects nothing and the membership ends up with NO
  // permissions. Found the hard way: the first multi-school browser test failed because the fixture
  // left the person role-less in school B, so they were refused everything there and the test could
  // not distinguish "the boundary works" from "the fixture is broken".
  // The RPC requires a platform admin caller, and the platform admin is one of the role users.
  const platformId=(await db.query("select user_id from public.platform_admins limit 1")).rows[0].user_id;
  // A dedicated owner for school B. `p_owner` is a USER ID, not an email (passing the email raised
  // `invalid input syntax for type uuid`), and the owner must exist before the call.
  const crossOwnerId=await createIdentity(db,E2E_CROSS_OWNER_EMAIL,"Browser Cross Owner",E2E_ROLE_PASSWORD);
  await db.query("begin");
  await db.query("select set_config('request.jwt.claim.sub',$1,true)",[platformId]);
  // Four arguments only: the remaining six have server-side defaults, and passing an explicit NULL
  // for `p_plan` overrides the 'trial' default and raises "Unknown plan".
  const otherSchool=(await db.query("select public.platform_create_school($1,$2,$3,$4) id",[
    crossOwnerId,E2E_CROSS_SCHOOL,`cross-browser-${id.slice(0,8)}`,"primary"])).rows[0].id;
  await db.query("commit");
  await db.query(`insert into public.platform_subscription_invoices
   (school_id,invoice_number,plan_key,billing_cycle,plan_name,unit_price,subtotal,total_amount,period_start,period_end,due_on)
   select $1,'PSI-E2E-CROSS','standard','monthly',name,price_monthly,price_monthly,price_monthly,current_date,current_date+interval '1 month',current_date
   from public.subscription_plans where key='standard'`,[otherSchool]);
  // The dual-school person. School A: school_admin (full authority). School B: teacher only, so
  // the browser can check that A-side authority does not follow the user into B.
  const dualId=await createIdentity(db,E2E_DUAL_EMAIL,"Browser Dual School",E2E_ROLE_PASSWORD);
  for(const [schoolId,roleKey] of [[school,"school_admin"],[otherSchool,"teacher"]]){
    const existing=(await db.query("select id from public.school_memberships where school_id=$1 and user_id=$2",[schoolId,dualId])).rowCount;
    if(existing)continue;
    const membership=randomUUID();
    await db.query("insert into public.school_memberships(id,school_id,user_id,status,created_by) values($1,$2,$3,'active',$4)",[membership,schoolId,dualId,id]);
    await db.query("insert into public.membership_roles(school_id,membership_id,role_id) select $1,$2,id from public.roles where school_id=$1 and key=$3",[schoolId,membership,roleKey]);
  }
  const parentId=randomUUID(),parentPassword=await hashPassword(E2E_PARENT_PASSWORD);
  await db.query('insert into better_auth."user"(id,name,email,"emailVerified") values($1,$2,$3,true)',[parentId,"Browser Parent",E2E_PARENT_EMAIL]);
  await db.query('insert into better_auth.account("accountId","providerId","userId",password) values($1,$2,$3,$4)',[parentId,"credential",parentId,parentPassword]);
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)",[parentId,E2E_PARENT_EMAIL,{full_name:"Browser Parent"}]);
  const studentUser=(await db.query('select id from better_auth."user" where email=$1',[E2E_ROLE_USERS.student])).rows[0].id;
  const student=(await db.query("insert into public.students(school_id,user_id,first_name,last_name,gender,date_of_birth) values($1,$2,'Claim','Child','female','2018-01-01') returning id",[school,studentUser])).rows[0].id;
  const guardian=(await db.query("insert into public.guardians(school_id,full_name,email,phone) values($1,'Browser Parent',$2,'+255700123456') returning id",[school,E2E_PARENT_EMAIL])).rows[0].id;
  await db.query("insert into public.student_guardians(school_id,student_id,guardian_id,relationship) values($1,$2,$3,'guardian')",[school,student,guardian]);
  const year=(await db.query("insert into public.academic_years(school_id,name,starts_on,ends_on,is_current) values($1,'E2E 2026','2026-01-01','2026-12-31',true) returning id",[school])).rows[0].id;
  const term=(await db.query("insert into public.terms(school_id,academic_year_id,name,term_number,starts_on,ends_on,is_current) values($1,$2,'E2E Term 1',1,'2026-01-01','2026-06-30',true) returning id",[school,year])).rows[0].id;
  const klass=(await db.query("insert into public.classes(school_id,name,level_group,level_order) values($1,'E2E Standard 1','primary',1) returning id",[school])).rows[0].id;
  const stream=(await db.query("insert into public.streams(school_id,class_id,name,capacity) values($1,$2,'A',40) returning id",[school,klass])).rows[0].id;
  const subject=(await db.query("insert into public.subjects(school_id,name,code) values($1,'E2E Mathematics','E2EM') returning id",[school])).rows[0].id;
  await db.query("insert into public.class_subjects(school_id,class_id,subject_id) values($1,$2,$3)",[school,klass,subject]);
  await db.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,stream_id) values($1,$2,$3,$4,$5)",[school,student,year,klass,stream]);
  const feeCategory=(await db.query("insert into public.fee_categories(school_id,name,code) values($1,'E2E Tuition','E2ET') returning id",[school])).rows[0].id;
  const feeStructure=(await db.query("insert into public.fee_structures(school_id,academic_year_id,class_id,name,currency) values($1,$2,$3,'E2E Standard Fees','TZS') returning id",[school,year,klass])).rows[0].id;
  await db.query("insert into public.fee_items(school_id,fee_structure_id,fee_category_id,term_id,amount) values($1,$2,$3,$4,100000.00)",[school,feeStructure,feeCategory,term]);
  await db.query("select public.generate_invoices_core($1,$2,$3,$4,current_date+14)",[school,feeStructure,term,student]);
  const teacherMembership=(await db.query("select m.id from public.school_memberships m join auth.users u on u.id=m.user_id where m.school_id=$1 and u.email=$2",[school,E2E_ROLE_USERS.teacher])).rows[0].id;
  await db.query("insert into public.teacher_assignments(school_id,academic_year_id,membership_id,class_id,stream_id,subject_id,is_class_teacher) values($1,$2,$3,$4,$5,$6,true)",[school,year,teacherMembership,klass,stream,subject]);
  // FI-02 report card: a published exam with a mark for the fixture pupil, and a second pupil in
  // the same class so the card has a real cohort (a position out of one proves nothing). Marks are
  // entered by the teacher identity, and the exam is published, because a report card only ever
  // shows published papers.
  const teacherUser=(await db.query("select id from auth.users where email=$1",[E2E_ROLE_USERS.teacher])).rows[0].id;
  const exam=(await db.query("insert into public.exams(school_id,academic_year_id,term_id,name,kind,held_on,max_marks,status,created_by) values($1,$2,$3,'E2E Midterm','exam','2026-03-10',100,'published',$4) returning id",[school,year,term,teacherUser])).rows[0].id;
  const mate=(await db.query("insert into public.students(school_id,first_name,last_name,gender,date_of_birth) values($1,'Cohort','Mate','male','2018-02-02') returning id",[school])).rows[0].id;
  await db.query("insert into public.student_enrollments(school_id,student_id,academic_year_id,class_id,stream_id) values($1,$2,$3,$4,$5)",[school,mate,year,klass,stream]);
  await db.query("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,68,true,$5)",[school,exam,student,subject,teacherUser]);
  await db.query("insert into public.exam_results(school_id,exam_id,student_id,subject_id,marks,is_current,entered_by) values($1,$2,$3,$4,52,true,$5)",[school,exam,mate,subject,teacherUser]);
  await db.query("begin");await db.query("select set_config('request.jwt.claim.sub',$1,true)",[id]);await db.query("select public.create_guardian_invitation($1,$2,$3,14)",[guardian,student,createHash("sha256").update(E2E_GUARDIAN_TOKEN).digest("hex")]);await db.query("commit");
 }finally{await db.end();}
}
