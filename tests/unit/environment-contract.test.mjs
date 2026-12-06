import assert from "node:assert/strict";
import {readdirSync,readFileSync,statSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

function files(root){return readdirSync(root).flatMap(name=>{const path=join(root,name);return statSync(path).isDirectory()?files(path):[path];});}
const sources=files("src").filter(path=>/\.(?:ts|tsx|js|mjs)$/.test(path));
const used=new Map();
for(const path of sources){const source=readFileSync(path,"utf8");for(const match of source.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\])/g)){const name=match[1]??match[2];if(!used.has(name))used.set(name,[]);used.get(name).push(path);}}
const example=readFileSync(".env.example","utf8");
const documented=new Set([...example.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match=>match[1]));

test("active runtime code contains no obsolete or misspelled environment keys",()=>{for(const name of ["AUTH_PROVIDER","AUTH_SECRET","CON_SECRET","SCHOOL_WEBHOOK_SECRRET","AZAMPAY_ENV"])assert.equal(used.has(name),false,`${name}: ${used.get(name)?.join(",")}`);});
test("unpooled owner URL is never read by deployed runtime source",()=>assert.equal(used.has("DATABASE_URL_UNPOOLED"),false));
test("database, auth, provider and worker runtime contracts are documented",()=>{for(const name of ["DATABASE_URL","AUTH_DATABASE_URL","AUTH_DB_ROLE","DB_APP_ROLE","DATABASE_TARGET_FINGERPRINT","DATABASE_URL_UNPOOLED","BETTER_AUTH_SECRET","UPLOAD_INTENT_SECRET","APP_URL","SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_PASSWORD","MAIL_FROM","CRON_SECRET","PAYMENT_SECRET_KEY","R2_ACCOUNT_ID","R2_ACCESS_KEY_ID","R2_SECRET_ACCESS_KEY","R2_BUCKET","R2_ENDPOINT","AZAMPAY_ENVIRONMENT","PLATFORM_AZAMPAY_ENVIRONMENT","SCHOOL_WEBHOOK_SECRET","PLATFORM_WEBHOOK_SECRET","BEEM_API_KEY","BEEM_SECRET_KEY","BEEM_SENDER_ID","RECONCILE_MAX_ORDERS","RECONCILE_PER_SCHOOL"])assert.equal(documented.has(name),true,name);});
test("platform AzamPay environment has no implicit sandbox fallback",()=>{const source=readFileSync("src/lib/payments/platform-settlement.ts","utf8");assert.doesNotMatch(source,/PLATFORM_AZAMPAY_ENVIRONMENT\s*\?\?\s*["']sandbox["']/);assert.match(source,/environment !== "sandbox" && environment !== "production"/);});
