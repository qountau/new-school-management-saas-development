import assert from "node:assert/strict";
import {test} from "node:test";
import {schoolAzamPayEnvironment} from "../../src/lib/payments/azampay/environment.ts";
test("school AzamPay sandbox mode requires the canonical explicit variable",()=>{assert.deepEqual(schoolAzamPayEnvironment({AZAMPAY_ENVIRONMENT:"sandbox"}),{ok:true,environment:"sandbox"});assert.deepEqual(schoolAzamPayEnvironment({AZAMPAY_ENV:"sandbox"}),{ok:false,code:"environment_not_configured"});assert.deepEqual(schoolAzamPayEnvironment({}),{ok:false,code:"environment_not_configured"});});
test("school AzamPay production is explicit and invalid modes fail closed",()=>{assert.deepEqual(schoolAzamPayEnvironment({AZAMPAY_ENVIRONMENT:" production "}),{ok:true,environment:"production"});for(const value of ["live","test","prod"])assert.deepEqual(schoolAzamPayEnvironment({AZAMPAY_ENVIRONMENT:value}),{ok:false,code:"invalid_environment"});});
