import assert from "node:assert/strict";
import {test} from "node:test";
import {classifyBeemResponse} from "../../src/lib/sms/beem-response.ts";
test("2xx is provider-accepted only with a validated request identifier",()=>{
 assert.deepEqual(classifyBeemResponse(200,JSON.stringify({request_id:"req-123"})),{outcome:"accepted",requestId:"req-123"});
 assert.deepEqual(classifyBeemResponse(202,JSON.stringify({data:{request_id:"req-456"}})),{outcome:"accepted",requestId:"req-456"});
 for(const body of ["", "not json", "{}",'{"request_id":""}'])assert.deepEqual(classifyBeemResponse(200,body),{outcome:"ambiguous",requestId:null});
});
test("server, timeout and transport-like HTTP outcomes are ambiguous",()=>{
 for(const status of [408,500,502,503,504])assert.equal(classifyBeemResponse(status,"service unavailable").outcome,"ambiguous");
});
test("non-timeout 4xx is a definite request rejection",()=>{
 for(const status of [400,401,403,404,422,429])assert.equal(classifyBeemResponse(status,'{"message":"rejected"}').outcome,"rejected");
});
