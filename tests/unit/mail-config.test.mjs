import assert from "node:assert/strict";
import {test} from "node:test";
import {mailConfigurationReadiness} from "../../src/lib/mail-config.ts";
const valid={SMTP_HOST:"smtp.example.invalid",SMTP_PORT:"587",SMTP_USER:"mailer",SMTP_PASSWORD:"secret",MAIL_FROM:"mail@example.invalid"};
test("mandatory auth mail configuration requires every non-empty setting",()=>{for(const name of Object.keys(valid)){const env={...valid,[name]:" "};assert.deepEqual(mailConfigurationReadiness(env),{ok:false,code:"missing_configuration"},name);}assert.deepEqual(mailConfigurationReadiness(valid),{ok:true});});
test("SMTP port must be an integer in the valid TCP range",()=>{for(const port of ["0","65536","587.5","invalid"])assert.deepEqual(mailConfigurationReadiness({...valid,SMTP_PORT:port}),{ok:false,code:"invalid_port"});});
test("mail readiness never returns configuration values",()=>assert.doesNotMatch(JSON.stringify(mailConfigurationReadiness({...valid,SMTP_PASSWORD:"do-not-leak"})),/do-not-leak|smtp\.example|mailer/));
