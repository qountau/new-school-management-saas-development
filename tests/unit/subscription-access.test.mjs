import assert from "node:assert/strict";
import {test} from "node:test";
import {canManageSubscriptionPayment} from "../../src/lib/subscription-access.ts";

test("subscription checkout visibility requires settings.manage or platform administration",()=>{
 assert.equal(canManageSubscriptionPayment({isPlatformAdmin:false,perms:new Set()}),false);
 assert.equal(canManageSubscriptionPayment({isPlatformAdmin:false,perms:new Set(["finance.view"])}),false);
 assert.equal(canManageSubscriptionPayment({isPlatformAdmin:false,perms:new Set(["settings.manage"])}),true);
 assert.equal(canManageSubscriptionPayment({isPlatformAdmin:true,perms:new Set()}),true);
});

test("subscription page preserves read-only information and conditionally renders checkout",async()=>{
 const {readFile}=await import("node:fs/promises");
 const source=await readFile("src/app/(app)/subscription/page.tsx","utf8");
 assert.match(source,/planOverview\(ctx\)/);
 assert.match(source,/canManageSubscriptionPayment\(ctx\)/);
 assert.match(source,/authorized school administrator must complete subscription payments/i);
 assert.match(source,/canCheckout\s*\?\s*\(/);
});
