import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const { S, student, year } = await school({ name: "C2g" });
const bursar = await actor(S, PERMS.bursar);
const inv = await invoice(S, student, year, 50000, { number: "C2G-1" });
const c = await as(bursar);
try {
  const r = await c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", [S, student, inv, 10000, "Buyer", "255700000000", "b@e.invalid"]);
  console.log("order ok:", JSON.stringify(r.rows[0].o));
} catch (e) {
  console.log("FAILED:", e.code, "|", e.message.replace(/\s+/g," ").slice(0,120));
  console.log("constraint:", e.constraint, "| table:", e.table, "| detail:", String(e.detail).slice(0,100));
}
await c.query("rollback"); c.release();
await cleanup(S, [bursar]); await done();
