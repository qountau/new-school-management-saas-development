import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const { S, student, year } = await school({ name: "C2c" });
const bursar = await actor(S, PERMS.bursar);
const c = await as(bursar);
const mk = (inv, amt) => c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", [S, student, inv, amt, "Buyer", "+255700000000", "b@e.invalid"]).then(r => r.rows[0].o, e => ({ error: `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,80)}` }));
for (const [label, total, orders] of [["A", 50000, [10000, 10000, 40000]], ["B", 50000, [30000, 30000, 30000]], ["C", 50000, [50000, 50000]]]) {
  const inv = await invoice(S, student, year, total, { number: `C2C-${label}` });
  const made = [];
  for (const amt of orders) { const o = await mk(inv, amt); made.push(o.error ? o.error.slice(0,52) : `${o.order_id.slice(-6)}${o.reused?"(reused)":""}`); }
  const agg = (await c.query("select count(*)::int n, coalesce(sum(amount),0)::text s from public.gateway_orders where school_id=$1 and invoice_id=$2 and status in ('pending','processing')", [S, inv])).rows[0];
  console.log(`invoice ${total} -> orders ${JSON.stringify(made)} | live orders=${agg.n} totalling ${agg.s}`);
}
await c.query("commit"); c.release();
await cleanup(S, [bursar]); await done();
