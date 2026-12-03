export const REQUIRED_RUNTIME_MEMBERSHIPS=["authenticated","maintenance_service","settlement_service","sms_service"] as const;
export type RuntimeRoleCode="ok"|"missing_role"|"missing_membership"|"unexpected_membership"|"inherit_enabled"|"elevated_privilege"|"runtime_login_missing";
export type RuntimeRoleFinding={code:RuntimeRoleCode;role?:string};
export type RuntimeRoleSnapshot={login:string|null;canLogin:boolean;inherit:boolean;superuser:boolean;createRole:boolean;createDb:boolean;replication:boolean;bypassRls:boolean;availableRoles:string[];memberships:string[]};

/** Pure assessment used by the read-only operator preflight and regression tests. */
export function assessRuntimeRole(snapshot:RuntimeRoleSnapshot):RuntimeRoleFinding[]{
 const findings:RuntimeRoleFinding[]=[];
 if(!snapshot.login||!snapshot.canLogin)findings.push({code:"runtime_login_missing"});
 if(snapshot.inherit)findings.push({code:"inherit_enabled"});
 if(snapshot.superuser||snapshot.createRole||snapshot.createDb||snapshot.replication||snapshot.bypassRls)findings.push({code:"elevated_privilege"});
 for(const role of REQUIRED_RUNTIME_MEMBERSHIPS){
  if(!snapshot.availableRoles.includes(role))findings.push({code:"missing_role",role});
  else if(!snapshot.memberships.includes(role))findings.push({code:"missing_membership",role});
 }
 for(const role of snapshot.memberships)if(!(REQUIRED_RUNTIME_MEMBERSHIPS as readonly string[]).includes(role))findings.push({code:"unexpected_membership",role});
 return findings.length?findings:[{code:"ok"}];
}
