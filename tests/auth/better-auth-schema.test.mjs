import assert from "node:assert/strict";
import {after,test} from "node:test";
import {auth} from "../../src/lib/better-auth.ts";
import {authPool} from "../../src/db/auth.ts";

after(()=>authPool.end());
const expectedType=(field)=>field.type==="date"?"timestamp with time zone":field.type==="boolean"?"boolean":field.type==="number"?(field.bigint?"bigint":"integer"):"text";

test("migrated Better Auth schema matches the exact installed adapter models",async()=>{
 const ctx=await auth.$context;
 const columns=(await authPool.query(`select table_name,column_name,data_type,is_nullable from information_schema.columns where table_schema='better_auth'`)).rows;
 const byKey=new Map(columns.map((c)=>[`${c.table_name}.${c.column_name}`,c]));
 for(const [logical,model] of Object.entries(ctx.tables)){
  const table=model.modelName??logical;
  const id=byKey.get(`${table}.id`);assert.ok(id,`${table}.id is required by Better Auth ${ctx.version}`);assert.equal(id.data_type,"text");assert.equal(id.is_nullable,"NO");
  for(const field of Object.values(model.fields)){
   const name=field.fieldName??Object.entries(model.fields).find(([,value])=>value===field)?.[0];const actual=byKey.get(`${table}.${name}`);
   assert.ok(actual,`${table}.${name} is missing`);assert.equal(actual.data_type,expectedType(field),`${table}.${name} type`);
   if(field.required)assert.equal(actual.is_nullable,"NO",`${table}.${name} nullability`);
  }
 }
 const primary=(await authPool.query(`select c.relname table_name,json_agg(a.attname order by u.ord) columns
   from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace
   cross join lateral unnest(k.conkey) with ordinality u(attnum,ord) join pg_attribute a on a.attrelid=c.oid and a.attnum=u.attnum
   where n.nspname='better_auth' and k.contype='p' and c.relname=any($1) group by c.relname`,[Object.keys(ctx.tables)])).rows;
 assert.equal(primary.length,Object.keys(ctx.tables).length);for(const row of primary)assert.deepEqual(row.columns,["id"],`${row.table_name} primary key`);
 for(const [table,column] of [["user","email"],["session","token"],["rateLimit","key"]]){
  const unique=(await authPool.query(`select count(*)::int n from pg_index i join pg_class c on c.oid=i.indrelid join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='better_auth' and c.relname=$1 and i.indisunique and $2=any(array(select a.attname from unnest(i.indkey::smallint[]) k join pg_attribute a on a.attrelid=c.oid and a.attnum=k))`,[table,column])).rows[0].n;
  assert.ok(unique>=1,`${table}.${column} must be unique`);
 }
});

test("auth runtime role cannot read unrelated business or financial tables",async()=>{
 for(const table of ["auth.users","public.schema_migrations","public.students","public.payments","public.platform_subscription_payments"]){
  await assert.rejects(authPool.query(`select * from ${table} limit 1`),/permission denied|row-level security/i,table);
 }
 for(const role of ["authenticated","maintenance_service","settlement_service"]){await assert.rejects(authPool.query(`set role ${role}`),/permission denied/i,role);}
});
