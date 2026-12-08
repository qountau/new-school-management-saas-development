import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const { S, student, year } = await school({ name: "C2e" });
const bursar = await actor(S, PERMS.bursar);
const c = await as(bursar);
const mk = async (inv, amt) => {
  await c.query("savepoint g");
  const o = await c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", [S, student, inv, amt, "Buyer", "+255700000000", "b@e.invalid"]).then(r => r.rows[0].o, e => ({ error: `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,70)}` }));
  await c.query("rollback to savepoint g");
  return o;
};
// two invoices for one pupil: 30,000 and 20,000 -> 50,000 outstanding in total
const i1 = await invoice(S, student, year, 30000, { number: "C2E-1" });
const i2 = await invoice(S, student, year, 20000, { number: "C2E-2" });
console.log("INV1 order 30,000:", JSON.stringify(await mk(i1, 30000)).slice(0,70));
console.log("INV2 order 20,000:", JSON.stringify(await mk(i2, 20000)).slice(0,70));
console.log("now a parent pays BOTH invoices in full with no invoice selected (whole-pupil checkout):");
const all = await mk(null, 50000);
console.log("WHOLE-PUPIL ORDER:", JSON.stringify(all).slice(0,110));
await c.query("commit"); c.release();
const live = (await q("select count(*)::int n, coalesce(sum(amount),0)::text s from public.gateway_orders where school_id=$1 and status in ('pending','processing')", [S])).rows[0];
console.log(`LIVE ORDERS: ${live.n} totalling ${live.s} for a pupil who owes 50000`);
await cleanup(S, [bursar]); await done();
