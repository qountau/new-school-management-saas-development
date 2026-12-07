import pg from "pg";
const p = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const S="00000000-0000-4000-8000-0000006e0001", ST="00000000-0000-4000-8000-0000006e0002", U="00000000-0000-4000-8000-0000006e0003";
try {
  const c = await p.connect();
  await c.query("begin"); await c.query("select set_config('request.jwt.claim.sub',$1,true)",[U]);
  const read = async () => (await c.query("select first_name,last_name,address,updated_at from public.students where id=$1",[ST])).rows[0];
  const upd = (f,v) => c.query("select public.update_student($1,$2,'',$3,'female','2015-01-01','',$4,'',$5)",
     [ST, f.first_name??"Orig", f.last_name??"Name", f.address??null, v??null]);
  const v0 = (await read()).updated_at;
  const r1 = await upd({ address: "Kinondoni" }, v0);
  console.log("after set address:", JSON.stringify(await read()));
  const fresh = await read();
  const r2 = await upd({ last_name: "Ndosi" }, fresh.updated_at);
  const after = await read();
  console.log("after set surname:", JSON.stringify(after));
  console.log("address preserved:", after.address === "Kinondoni");
  await c.query("rollback"); c.release();
} catch(e){ console.log("ERR", e.message, e.code); }
finally { await p.end(); }
