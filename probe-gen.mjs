import pg from "pg";
const p=new pg.Pool({connectionString:process.env.DATABASE_URL});
const q=(s,a)=>(p.query(s,a)).then(r=>r.rows);
for (const n of ["generate_invoices","generate_invoices_core","generate_invoices_v2","generate_term_invoices","generate_term_invoices_core","_invoice_engine"]) {
  const d=(await q(`select pg_get_functiondef(p.oid) d, pg_get_function_arguments(p.oid) a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=$1 and p.prokind='f'`,[n]))[0];
  console.log(`### ${n}(${d.a})  ${d.d.length} chars`);
}
// who calls whom
for (const r of await q(`select caller.proname caller, callee.proname callee
  from pg_proc caller join pg_depend dep on dep.objid=caller.oid
  join pg_proc callee on callee.oid=dep.refobjid
  where callee.proname in ('generate_invoices','generate_invoices_core','generate_invoices_v2','generate_term_invoices','generate_term_invoices_core','_invoice_engine')
  and caller.proname not in ('generate_invoices','_invoice_engine') and dep.refobjsubid=0 and caller.prokind='f'
  order by 1,2`)) console.log("  ", r.caller,"->",r.callee);
// triggers
for (const r of await q(`select tgname, tgrelid::regclass t, p.proname from pg_trigger t join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal and p.proname ilike '%invoice%'`)) console.log("  trigger",r.tgname,"on",r.t,"->",r.proname);
await p.end();
