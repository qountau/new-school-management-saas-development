import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const config=JSON.parse(readFileSync("vercel.json","utf8"));
const dailyMinutes=path=>{const schedule=config.crons.find(c=>c.path===path)?.schedule;assert.ok(schedule,`missing ${path}`);const [minute,hour,dom,month,dow]=schedule.split(" ");assert.deepEqual([dom,month,dow],["*","*","*"]);assert.match(minute,/^\d+$/);assert.match(hour,/^\d+$/);return Number(hour)*60+Number(minute);};
test("daily SMS fallback follows invoice and reminder generation with bounded queue delay",()=>{
 const invoices=dailyMinutes("/api/cron/invoices"),reminders=dailyMinutes("/api/cron/reminders"),sms=dailyMinutes("/api/cron/sms");
 assert.ok(invoices<reminders,"invoices must precede reminders");
 assert.ok(reminders<sms,"SMS dispatch must follow reminder enqueueing");
 assert.ok(sms-reminders<=30,"daily reminder queue delay must be at most 30 minutes");
});
test("SMS fallback remains once daily pending owner verification of Vercel plan frequency",()=>{
 assert.equal(config.crons.filter(c=>c.path==="/api/cron/sms").length,1);
 assert.match(config.crons.find(c=>c.path==="/api/cron/sms").schedule,/^\d+ \d+ \* \* \*$/);
});
