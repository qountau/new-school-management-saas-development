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
 const tableNames=Object.values(ctx.tables).map((model)=>model.modelName);
 const primary=(await authPool.query(`select c.relname table_name,json_agg(a.attname order by u.ord) columns
   from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace
   cross join lateral unnest(k.conkey) with ordinality u(attnum,ord) join pg_attribute a on a.attrelid=c.oid and a.attnum=u.attnum
   where n.nspname='better_auth' and k.contype='p' and c.relname=any($1) group by c.relname`,[tableNames])).rows;
 assert.equal(primary.length,tableNames.length);for(const row of primary)assert.deepEqual(row.columns,["id"],`${row.table_name} primary key`);
 for(const model of Object.values(ctx.tables))for(const [logical,field] of Object.entries(model.fields)){
  const table=model.modelName;const column=field.fieldName??logical;
  if(field.unique||field.index){
   const indexed=(await authPool.query(`select count(*)::int n from pg_index i join pg_class c on c.oid=i.indrelid join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid and a.attname=$2
     where n.nspname='better_auth' and c.relname=$1 and i.indisvalid and i.indisready and i.indpred is null and i.indkey[0]=a.attnum and ($3::boolean=false or (i.indisunique and i.indnkeyatts=1))`,[table,column,Boolean(field.unique)])).rows[0].n;
   assert.ok(indexed>=1,`${table}.${column} requires a valid ${field.unique?"single-column unique ":""}index`);
  }
  if(field.references){
   const target=ctx.tables[field.references.model]?.modelName??field.references.model;
   const fk=(await authPool.query(`select tc.relname target_table,ta.attname target_column,k.confdeltype
     from pg_constraint k join pg_class sc on sc.oid=k.conrelid join pg_namespace n on n.oid=sc.relnamespace
     join pg_attribute sa on sa.attrelid=sc.oid and sa.attnum=k.conkey[1]
     join pg_class tc on tc.oid=k.confrelid join pg_attribute ta on ta.attrelid=tc.oid and ta.attnum=k.confkey[1]
     where n.nspname='better_auth' and k.contype='f' and sc.relname=$1 and sa.attname=$2`,[table,column])).rows[0];
   assert.ok(fk,`${table}.${column} foreign key is required`);assert.equal(fk.target_table,target,`${table}.${column} target table`);assert.equal(fk.target_column,field.references.field,`${table}.${column} target column`);
   if(field.references.onDelete)assert.equal(fk.confdeltype,field.references.onDelete==="cascade"?"c":"a",`${table}.${column} on delete`);
  }
 }
});

test("auth runtime role cannot read unrelated business or financial tables",async()=>{
 for(const table of ["auth.users","public.schema_migrations","public.students","public.payments","public.platform_subscription_payments"]){
  await assert.rejects(authPool.query(`select * from ${table} limit 1`),/permission denied|row-level security/i,table);
 }
 for(const role of ["authenticated","maintenance_service","settlement_service"]){await assert.rejects(authPool.query(`set role ${role}`),/permission denied/i,role);}
});
