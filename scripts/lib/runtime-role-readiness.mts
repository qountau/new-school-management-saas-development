export const REQUIRED_RUNTIME_MEMBERSHIPS=["authenticated","maintenance_service","settlement_service","sms_service"] as const;
export type RuntimeRoleCode="ok"|"missing_role"|"missing_membership"|"unexpected_membership"|"inherit_enabled"|"elevated_privilege"|"runtime_login_missing"|"set_role_disabled"|"membership_inherit_enabled"|"membership_admin_enabled";
export type RuntimeRoleFinding={code:RuntimeRoleCode;role?:string};
export type RuntimeMembership={role:string;setRole:boolean;inherit:boolean;admin:boolean};
export type RuntimeRoleSnapshot={login:string|null;canLogin:boolean;inherit:boolean;superuser:boolean;createRole:boolean;createDb:boolean;replication:boolean;bypassRls:boolean;availableRoles:string[];memberships:RuntimeMembership[]};

/** Pure assessment used by the read-only operator preflight and regression tests. */
export function assessRuntimeRole(snapshot:RuntimeRoleSnapshot):RuntimeRoleFinding[]{
 const findings:RuntimeRoleFinding[]=[];
 if(!snapshot.login||!snapshot.canLogin)findings.push({code:"runtime_login_missing"});
 if(snapshot.inherit)findings.push({code:"inherit_enabled"});
 if(snapshot.superuser||snapshot.createRole||snapshot.createDb||snapshot.replication||snapshot.bypassRls)findings.push({code:"elevated_privilege"});
 for(const role of REQUIRED_RUNTIME_MEMBERSHIPS){
  if(!snapshot.availableRoles.includes(role)){findings.push({code:"missing_role",role});continue;}
  const membership=snapshot.memberships.find(item=>item.role===role);
  if(!membership){findings.push({code:"missing_membership",role});continue;}
  if(!membership.setRole)findings.push({code:"set_role_disabled",role});
  if(membership.inherit)findings.push({code:"membership_inherit_enabled",role});
  if(membership.admin)findings.push({code:"membership_admin_enabled",role});
 }
 for(const membership of snapshot.memberships)if(!(REQUIRED_RUNTIME_MEMBERSHIPS as readonly string[]).includes(membership.role))findings.push({code:"unexpected_membership",role:membership.role});
 return findings.length?findings:[{code:"ok"}];
}
