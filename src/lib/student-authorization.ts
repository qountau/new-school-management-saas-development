export type StudentAuthorizationContext={perms:ReadonlySet<string>;roles:readonly string[]};
export type StudentOperation="view"|"create"|"guardians"|"attendance"|"documents";
const POLICY:Record<StudentOperation,{permission:string;linked:boolean}>={view:{permission:"students.view",linked:true},create:{permission:"students.create",linked:false},guardians:{permission:"guardians.manage",linked:true},attendance:{permission:"attendance.view",linked:true},documents:{permission:"documents.view",linked:true}};
export function assertStudentOperation(ctx:StudentAuthorizationContext,operation:StudentOperation):void{
 const rule=POLICY[operation];const linked=ctx.roles.includes("parent")||ctx.roles.includes("student");
 if(!ctx.perms.has(rule.permission)&&!(rule.linked&&linked))throw Object.assign(new Error("Forbidden"),{code:"42501"});
}
