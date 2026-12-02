import {createHash} from "node:crypto";
export type DatabaseTarget={endpoint:string;port:string;database:string;fingerprint:string};
export type TargetCheck={ok:boolean;code:"verified"|"expected_not_configured"|"different_endpoint"|"different_database"|"expected_mismatch"|"invalid_configuration";fingerprint?:string};

/** Derive a non-secret identity from configured endpoint, port and database. Neon pooled/direct hostnames normalize to one endpoint. */
export function databaseTarget(connectionString:string):DatabaseTarget{
 const url=new URL(connectionString);if(!/^postgres(ql)?:$/.test(url.protocol)||!url.hostname)throw new Error("invalid database target");
 const endpoint=url.hostname.toLowerCase().replace(/-pooler(?=\.)/,"");const port=url.port||"5432";const database=decodeURIComponent(url.pathname.replace(/^\//,""));if(!database)throw new Error("database name missing");
 const fingerprint=createHash("sha256").update(`${endpoint}\n${port}\n${database}`).digest("hex");return{endpoint,port,database,fingerprint};
}
export function checkDatabaseTargets(appUrl:string,authUrl:string,expected?:string):TargetCheck{
 try{const app=databaseTarget(appUrl),auth=databaseTarget(authUrl);if(app.endpoint!==auth.endpoint||app.port!==auth.port)return{ok:false,code:"different_endpoint"};if(app.database!==auth.database)return{ok:false,code:"different_database"};
  if(expected){if(!/^[a-f0-9]{64}$/.test(expected)||expected!==app.fingerprint)return{ok:false,code:"expected_mismatch"};return{ok:true,code:"verified",fingerprint:app.fingerprint};}
  return{ok:true,code:"expected_not_configured",fingerprint:app.fingerprint};
 }catch{return{ok:false,code:"invalid_configuration"};}
}
