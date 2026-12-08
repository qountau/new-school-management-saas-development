import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C2a" });
const bursar = await actor(S, PERMS.bursar);
const t = (n, o) => console.log(`${n}: ${o}`);
const attempt = async (c, label, args) => {
  await c.query("savepoint g");
  const out = await c.query("select public.create_gateway_order($1,$2,$3,$4,$5,$6,$7) o", args)
    .then(r => `ACCEPTED ${JSON.stringify(r.rows[0].o).slice(0,60)}`, e => `${e.code}: ${e.message.replace(/\s+/g," ").slice(0,58)}`);
  await c.query("rollback to savepoint g");
  return out;
};
// online payments are off platform-wide by default; the app role cannot flip it, so do
// that as the owner (a platform setting, not something any customer can reach).
await q("insert into public.system_settings (key,value) values ('online_payments_enabled','on') on conflict (key) do update set value='on'");
const c = await as(bursar);
const inv = await invoice(S, student, year, 50000, { number: "C2-1" });

// 1. fractional amount refused
t("G1 fractional order 1500.50", await attempt(c, "g1", [S, student, inv, 1500.50, "Buyer", "255700000000", "b@e.invalid"]));

// 2. amount ABOVE the invoice's outstanding balance — is there a ceiling?
t("G2 order 500,000 against a 50,000 invoice", await attempt(c, "g2", [S, student, inv, 500000, "Buyer", "255700000000", "b@e.invalid"]));

// 3. invoice belonging to ANOTHER student
const st2 = (await q("insert into public.students (school_id,first_name,last_name,gender,date_of_birth,status,admission_number) values ($1,'Other','Pupil','female','2011-01-01','active','C2-2') returning id",[S])).rows[0].id;
t("G3 someone else's invoice", await attempt(c, "g3", [S, st2, inv, 1000, "Buyer", "255700000000", "b@e.invalid"]));

// 4. a VOIDED invoice
const vinv = await invoice(S, student, year, 20000, { number: "C2-2" });
await c.query("select public.void_invoice($1,$2,$3)", [S, vinv, "voided before ordering"]);
t("G4 order against a VOIDED invoice", await attempt(c, "g4", [S, student, vinv, 1000, "Buyer", "255700000000", "b@e.invalid"]));

// 5. replay: same student+invoice+amount twice -> same order?
const o1 = await c.query("select public.create_gateway_order($1,$2,$3,10000,$4,$5,$6) o", [S, student, inv, "Buyer", "255700000000", "b@e.invalid"]).then(r=>r.rows[0].o, e=>e.code);
const o2 = await c.query("select public.create_gateway_order($1,$2,$3,10000,$4,$5,$6) o", [S, student, inv, "Buyer", "255700000000", "b@e.invalid"]).then(r=>r.rows[0].o, e=>e.code);
t("G5 replay same order request", `first=${JSON.stringify(o1).slice(0,90)} second key=${o2?.order_id ?? o2}`);
await c.query("commit"); c.release();
await cleanup(S, [bursar]); await done();
