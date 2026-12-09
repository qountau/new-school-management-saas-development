import { Pool } from "pg";
import {checkDatabaseTargets} from "@/lib/database-target";
import {AUTH_SCHEMA,DEFAULT_AUTH_ROLE} from "@/lib/config/issues";

const authUrl=process.env.AUTH_DATABASE_URL?.trim();
if(!authUrl) throw new Error("AUTH_DATABASE_URL is required for Better Auth");
if(process.env.NODE_ENV==="production"){
  const app=process.env.DATABASE_URL?.trim();
  if(!app) throw new Error("DATABASE_URL is required");
  const appUser=new URL(app).username; const authUser=new URL(authUrl).username;
  const expectedRole=process.env.AUTH_DB_ROLE?.trim()||DEFAULT_AUTH_ROLE;
  if(!appUser||!authUser||appUser===authUser) throw new Error("AUTH_DATABASE_URL must use a dedicated database role in production");
  if(authUser!==expectedRole) throw new Error("AUTH_DATABASE_URL username does not match AUTH_DB_ROLE");
  const configuredSchema=process.env.AUTH_DB_SCHEMA?.trim()||AUTH_SCHEMA;
  if(configuredSchema!==AUTH_SCHEMA) throw new Error(`AUTH_DB_SCHEMA must be ${AUTH_SCHEMA}`);
  const target=checkDatabaseTargets(app,authUrl,process.env.DATABASE_TARGET_FINGERPRINT?.trim());
  if(!target.ok) throw new Error(`AUTH_DATABASE_URL target validation failed: ${target.code}`);
}
const globalAuth=globalThis as typeof globalThis&{__shuledeskAuthPool?:Pool};
export const authPool=globalAuth.__shuledeskAuthPool??new Pool({
  connectionString:authUrl,max:Number(process.env.AUTH_DB_POOL_MAX??5),idleTimeoutMillis:30_000,
  connectionTimeoutMillis:10_000,statement_timeout:20_000,idle_in_transaction_session_timeout:20_000,
  application_name:"shuledesk-better-auth",
});
authPool.on("error",(error)=>console.error("[auth-db] idle client error",error.message));
if(process.env.NODE_ENV!=="production") globalAuth.__shuledeskAuthPool=authPool;
