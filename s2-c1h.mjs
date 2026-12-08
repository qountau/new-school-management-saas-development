import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1h" });
const bursar = await actor(S, PERMS.bursar);
const NOV = "2026-11-15";
const t = (n, o) => console.log(`${n}: ${o}`);
const inv = await invoice(S, student, year, 60000, { number: "C1h-1" });
const c = await as(bursar);
const tryPay = async (label, args) => {
  await c.query("savepoint sp");
  const out = await c.query("select public.record_payment($1,$2,$3,'cash',$4,$5,'Office',$6,$7)", args).then(() => "ACCEPTED", e => `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,52)}`);
  await c.query("rollback to savepoint sp");
  t(label, out);
};
await tryPay("V4 zero amount        ", [S, student, 0, "RC-Z", NOV, "z-key-pad8", inv]);
await tryPay("V4 negative amount    ", [S, student, -5000, "RC-N", NOV, "n-key-pad8", inv]);
await tryPay("V4 50.005 (3 decimals)", [S, student, 50.005, "RC-H", NOV, "h-key-pad8", inv]);
await tryPay("V4 0.004 (3 decimals) ", [S, student, 0.004, "RC-H2", NOV, "h2-key-pad8", inv]);
await tryPay("V4 0.01 (smallest)    ", [S, student, 0.01, "RC-S", NOV, "s-key-pad8", inv]);
await tryPay("V4 99999999999999.99  ", [S, student, 99999999999999.99, "RC-B", NOV, "b-key-pad8", inv]);
await tryPay("V4 1e20 (overflow)    ", [S, student, 1e20, "RC-O", NOV, "o-key-pad8", inv]);
// mixed currency: invoice in TZS, payment has no currency arg — what lands?
const cur = (await q("select currency from public.payments where school_id=$1 limit 1", [S])).rows[0];
t("V4 payment currency   ", cur ? cur.currency : "(no payments committed - all rolled back)");
await c.query("commit"); c.release();

// V3: closed-period bypass by changing the SESSION timezone
const cz = await as(bursar);
await cz.query("select public.close_financial_period($1,2026,9,$2)", [S, "close September for the test"]);
const before = await cz.query("select public.money_period_is_closed($1,'2026-09-10') s", [S]).then(r=>r.rows[0].s, e=>e.code);
await cz.query("set local timezone = 'Pacific/Kiritimati'");   // UTC+14: a different 'today'
const after = await cz.query("select public.money_period_is_closed($1,'2026-09-10') s", [S]).then(r=>r.rows[0].s, e=>e.code);
const pay9 = await cz.query("select public.record_payment($1,$2,1000,'cash',$3,'2026-09-10','Office',$4,$5)", [S, student, "RC-SEP", "sep-key-pad8", inv]).then(()=>"ACCEPTED", e=>e.code);
t("V3 closed period, session tz Pacific/Kiritimati", `guard before=${before} after=${after} | payment into Sep: ${pay9}`);
await cz.query("rollback"); cz.release();
await cleanup(S, [bursar]); await done();
