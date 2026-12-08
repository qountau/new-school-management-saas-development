import { school, actor, as, invoice, cleanup, done, q } from "./s2x.mjs";
const { S, student, year } = await school({ name: "Self" });
const bursar = await actor(S, ["finance.view", "finance.manage_fees"]);
const inv = await invoice(S, student, year, 100000);
const c = await as(bursar);
try {
  const r = await c.query("select public.record_payment($1,$2,40000,'cash',$3,'2026-11-15','Office',$4,$5) p", [S, student, "RC-1", "key-1", inv]);
  console.log("payment ok");
} catch (e) { console.log("REFUSED:", e.message); }
await c.query("commit"); c.release();
console.log("rows cleared:", await cleanup(S, [bursar]));
await done();
