export type SmsProviderOutcome={state:"accepted";providerId:string}|{state:"rejected"|"ambiguous";providerId:null};
export class SmsOutcomePersistenceError extends Error{
 constructor(public readonly providerOutcome:SmsProviderOutcome){super("SMS provider outcome could not be persisted");this.name="SmsOutcomePersistenceError";}
}
export async function executeSmsProviderAttempt(deps:{send:()=>Promise<{requestId:string}>;classify:(error:unknown)=>"rejected"|"ambiguous";persist:(outcome:SmsProviderOutcome)=>Promise<void>}):Promise<SmsProviderOutcome>{
 let outcome:SmsProviderOutcome;
 try{const result=await deps.send();outcome={state:"accepted",providerId:result.requestId};}
 catch(error){outcome={state:deps.classify(error),providerId:null};}
 try{await deps.persist(outcome);}catch{throw new SmsOutcomePersistenceError(outcome);}
 return outcome;
}
