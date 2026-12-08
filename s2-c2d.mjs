import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const { S, student, year } = await school({ name: "C2d" });
const bursar = await actor(S, PERMS.bursar);
const c = await as(bursar);
const mk = (inv, amt) => c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", [S, student, inv, amt, "Buyer", "+255700000000", "b@e.invalid"]).then(r => r.rows[0].o, e => ({ error: `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,80)}` }));
const inv = await invoice(S, student, year, 50000, { number: "C2D-1" });
const a = await mk(inv, 40000);
console.log("order 1:", JSON.stringify(a).slice(0,80));
const b = await mk(inv, 40000);   // same amount -> reuse, so use a different one
const c2 = await mk(inv, 30000);
console.log("order 2 (30,000, different amount):", JSON.stringify(c2).slice(0,110));
const live = (await c.query("select count(*)::int n, coalesce(sum(amount),0)::text s from public.gateway_orders where school_id=$1 and invoice_id=$2 and status in ('pending','processing')", [S, inv])).rows[0];
console.log(`LIVE ORDERS: ${live.n} totalling ${live.s} against an invoice of 50000`);
await c.query("commit"); c.release();
await cleanup(S, [bursar]); await done();
