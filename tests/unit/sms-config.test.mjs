import assert from "node:assert/strict";
import {test} from "node:test";
import {smsConfigurationReadiness} from "../../src/lib/sms/config.ts";
test("SMS configuration distinguishes credentials, sender presence and sender validity",()=>{assert.deepEqual(smsConfigurationReadiness({}),{ok:false,code:"missing_credentials"});assert.deepEqual(smsConfigurationReadiness({BEEM_API_KEY:"key",BEEM_SECRET_KEY:"secret"}),{ok:false,code:"sender_missing"});assert.deepEqual(smsConfigurationReadiness({BEEM_API_KEY:"key",BEEM_SECRET_KEY:"secret",BEEM_SENDER_ID:"bad sender!"}),{ok:false,code:"sender_invalid"});assert.deepEqual(smsConfigurationReadiness({BEEM_API_KEY:"key",BEEM_SECRET_KEY:"secret",BEEM_SENDER_ID:"ShuleDesk"}),{ok:true,config:{apiKey:"key",secretKey:"secret",senderId:"ShuleDesk"}});});
