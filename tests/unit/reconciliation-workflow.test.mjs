import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const workflow=readFileSync(".github/workflows/reconcile-payments.yml","utf8"),vercel=JSON.parse(readFileSync("vercel.json","utf8"));
test("reconciliation workflow is five-minute, authenticated, bounded and non-overlapping",()=>{assert.match(workflow,/cron:\s*["']\*\/5 \* \* \* \*["']/);assert.match(workflow,/workflow_dispatch:/);assert.match(workflow,/group:\s*platform-payment-reconciliation/);assert.match(workflow,/cancel-in-progress:\s*false/);assert.match(workflow,/RECONCILIATION_APP_URL/);assert.match(workflow,/CRON_SECRET/);assert.match(workflow,/--max-time 60/);assert.match(workflow,/--retry 2/);assert.match(workflow,/--retry-max-time 190/);assert.match(workflow,/if \(r\.errors > 0\) process\.exit\(1\)/);});
test("Vercel retains only the documented daily reconciliation fallback",()=>{const job=vercel.crons.find(item=>item.path==="/api/cron/platform-sync");assert.deepEqual(job,{path:"/api/cron/platform-sync",schedule:"0 1 * * *"});});
