import "dotenv/config";
import assert from "node:assert/strict";
import {before,after,test} from "node:test";
import pg from "pg";
import {PERMISSIONS} from "../../src/lib/permissions.ts";
const c=new pg.Client({connectionString:process.env.DATABASE_URL});before(()=>c.connect());after(()=>c.end());
test("TypeScript catalogue exactly matches authoritative database catalogue",async()=>{const actual=(await c.query("select key,module,description from public.permissions order by key")).rows;const expected=PERMISSIONS.map(p=>({...p})).sort((a,b)=>a.key.localeCompare(b.key));assert.deepEqual(actual,expected);});
test("all provisioned role permissions resolve to catalogue rows",async()=>{const dangling=(await c.query("select count(*)::int n from public.role_permissions rp left join public.permissions p on p.id=rp.permission_id where p.id is null")).rows[0].n;assert.equal(dangling,0);});
