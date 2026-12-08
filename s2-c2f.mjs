import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const { S, student, year } = await school({ name: "C2f" });
const bursar = await actor(S, PERMS.bursar);
const i1 = await invoice(S, student, year, 30000, { number: "C2F-1" });
const i2 = await invoice(S, student, year, 20000, { number: "C2F-2" });
const c = await as(bursar);
const mk = (inv, amt) => c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", [S, student, inv, amt, "Buyer", "+255700000000", "b@e.invalid"]).then(r => r.rows[0].o, e => ({ error: e.code }));
const a = await mk(i1, 30000), b = await mk(i2, 20000), d = await mk(null, 50000);
await c.query("commit"); c.release();
const rows = (await q("select order_id, invoice_id is null as whole_pupil, amount::text, status from public.gateway_orders where school_id=$1 order by initiated_at", [S])).rows;
console.log("orders committed to the table:");
for (const r of rows) console.log(`  ${r.order_id} whole_pupil=${r.whole_pupil} amount=${r.amount} status=${r.status}`);
console.log("live (pending/processing):", rows.filter(r=>["pending","processing"].includes(r.status)).length);
// a charge arriving against the SUPERSEDED invoice-1 order: does it survive?
const expired = rows.find(r => r.invoice_id === undefined ? false : r.status === "expired");
const states = [...new Set(rows.map(r=>r.status))];
console.log("distinct statuses:", states.join(","));
await cleanup(S, [bursar]); await done();
