import pg from "pg";
const p=new pg.Pool({connectionString:process.env.DATABASE_URL});
for (const n of ["generate_invoices","generate_invoices_core","generate_invoices_v2","generate_term_invoices","generate_term_invoices_core"]) {
  const d=(await p.query(`select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=$1 and p.prokind='f'`,[n])).rows[0].d;
  console.log(`\n#### ${n}`);
  console.log(d.split("\n").slice(1).join("\n").replace(/^\s*$/gm,"").trim());
}
await p.end();
