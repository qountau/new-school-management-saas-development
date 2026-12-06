import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const config=JSON.parse(readFileSync("vercel.json","utf8"));
test("every Vercel cron maps to an authenticated bounded Node route",()=>{assert.equal(config.crons.length,8);assert.equal(new Set(config.crons.map(c=>c.path)).size,config.crons.length);for(const cron of config.crons){assert.match(cron.schedule,/^(?:\d+|\*) (?:\d+|\*) \* \* \*$/);const source=readFileSync(`src/app${cron.path}/route.ts`,"utf8");assert.match(source,/runtime\s*=\s*["']nodejs["']/);assert.match(source,/maxDuration\s*=\s*60/);assert.match(source,/dynamic\s*=\s*["']force-dynamic["']/);assert.match(source,/CRON_SECRET/);assert.match(source,/bearerMatches/);}});
test("repository and CI pin the same supported Node major",()=>{const pkg=JSON.parse(readFileSync("package.json","utf8"));const ci=readFileSync(".github/workflows/ci.yml","utf8");assert.equal(pkg.engines.node,"22.x");assert.match(ci,/node-version:\s*22/);});
