import { school, actor, as, invoice, cleanup, done, q, PERMS } from "./s2x.mjs";
const { S, student, year } = await school({ name: "C1f" });
const bursar = await actor(S, PERMS.bursar);
const head = await actor(S, PERMS.head);
const NOV = "2026-11-15";
const inv = await invoice(S, student, year, 60000, { number: "C1f-1" });

// pay in full, commit, then fully refund — the ordinary "customer changed their mind" path
const cb = await as(bursar);
const pid = (await cb.query("select public.record_payment($1,$2,60000,'cash',$3,$4,'Office',$5,$6) p", [S, student, "RC-F", NOV, "f-key-pad8", inv])).rows[0].p;
await cb.query("commit"); cb.release();
const ch = await as(head);
await ch.query("select public.reverse_payment($1,$2,$3,$4,$5)", [S, pid, "refund", "parent withdrew, refund the fees", "MPESA-F-1"]);
await ch.query("commit"); ch.release();

// what invoiceDetail() returns for this page, exactly as the DAL queries it
const head_row = (await q(`select b.paid_amount::text paid_amount, b.balance::text balance, b.payment_status, b.status
  from public.invoice_balances b join public.invoices i on i.school_id=b.school_id and i.id=b.invoice_id
  where b.school_id=$1 and b.invoice_id=$2`, [S, inv])).rows[0];
const paymentsShown = (await q(`select pa.amount::text, p.status from public.payment_allocations pa
  join public.payments p on p.school_id=pa.school_id and p.id=pa.payment_id where pa.school_id=$1 and pa.invoice_id=$2`, [S, inv])).rows;

const buttonShown = Number(head_row.paid_amount) === 0;   // page.tsx line 37
const c2 = await as(bursar);
const serverSays = await c2.query("select public.void_invoice($1,$2,$3)", [S, inv, "raised in error, please void"]).then(() => "voided", e => `${e.code}`);
await c2.query("rollback"); c2.release();

console.log("invoiceDetail ->", JSON.stringify(head_row));
console.log("payments listed on the page ->", JSON.stringify(paymentsShown));
console.log("VOID BUTTON VISIBLE (paid_amount === 0):", buttonShown);
console.log("SERVER ANSWER for that click:", serverSays);
console.log(buttonShown && serverSays === "22023" ? ">>> FINDING: the button is offered and always fails" : "no mismatch");
await cleanup(S, [bursar, head]); await done();
