import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";

const workflow=readFileSync(".github/workflows/ci.yml","utf8");
const playwright=readFileSync("playwright.config.ts","utf8");
const productionServer=readFileSync("scripts/e2e-production-server.mjs","utf8");

const mandatory=["quality","database","browser","security","build"];
const checkoutSha="3d3c42e5aac5ba805825da76410c181273ba90b1";
const setupNodeSha="8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";

test("mandatory CI gates execute independently and feed a fail-closed aggregate",()=>{
 for(const job of mandatory){
  const block=workflow.match(new RegExp(`^  ${job}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]+:|\\Z)`,"m"))?.[1]??"";
  assert.ok(block,`${job} job exists`);
  assert.doesNotMatch(block,/^    needs:/m,`${job} must not be skipped because another mandatory gate failed`);
 }
 assert.match(workflow,/^  required-checks:\n[\s\S]*?^    if: always\(\)/m);
 assert.match(workflow,/needs: \[quality, database, browser, security, build\]/);
 assert.match(workflow,/if \[ "\$result" != "success" \]/);
});

test("maintained GitHub actions are immutable Node 24 runtime revisions",()=>{
 const actionRefs=[...workflow.matchAll(/uses:\s+(actions\/(?:checkout|setup-node))@([^\s]+)/g)];
 assert.equal(actionRefs.length,10);
 for(const [,action,sha] of actionRefs){assert.match(sha,/^[0-9a-f]{40}$/);assert.equal(sha,action==="actions/checkout"?checkoutSha:setupNodeSha);}
 assert.doesNotMatch(workflow,/actions\/(?:checkout|setup-node)@(?:v|main|master)/);
 for(const [,sha] of workflow.matchAll(/^\s*uses:\s+[^@\s]+@([^\s]+)/gm))assert.match(sha,/^[0-9a-f]{40}$/);
 assert.match(workflow,/actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2 \(Node 24\)/);
 assert.match(workflow,/gitleaks\/gitleaks-action@e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e # v3\.0\.0 \(Node 24\)/);
});

test("production browser acceptance uses genuine disposable HTTPS in front of next start",()=>{
 assert.match(workflow,/APP_URL: https:\/\/127\.0\.0\.1:3100/);
 // The step still has to RUN `npm run test:e2e`; it is allowed to capture output (and does,
 // because the server's stack and React digest are the only way to diagnose a page crash when
 // job logs are unreachable). Assert the command, not the step's exact two lines.
 assert.match(workflow,/name: Production-built browser acceptance[\s\S]{0,600}?npm run test:e2e/);
 assert.match(playwright,/productionOrigin="https:\/\/127\.0\.0\.1:3100"/);
 assert.match(playwright,/node scripts\/e2e-production-server\.mjs/);
 assert.match(productionServer,/APP_URL:externalOrigin/);
 assert.match(productionServer,/"x-forwarded-proto":"https"/);
 assert.match(productionServer,/subjectAltName=IP:127\.0\.0\.1/);
 assert.match(productionServer,/\["run","start"/);
 assert.doesNotMatch(productionServer,/rejectUnauthorized\s*:\s*false/);
});
