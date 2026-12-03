export type BeemSmsConfig={apiKey:string;secretKey:string;senderId:string};
export type SmsConfigurationReadiness={ok:true;config:BeemSmsConfig}|{ok:false;code:"missing_credentials"|"sender_missing"|"sender_invalid"};
const SENDER=/^[A-Za-z0-9]{3,11}$/;
export function smsConfigurationReadiness(env:NodeJS.ProcessEnv=process.env):SmsConfigurationReadiness{const apiKey=env.BEEM_API_KEY?.trim(),secretKey=(env.BEEM_SECRET_KEY??env.BEEM_API_SECRET)?.trim(),senderId=env.BEEM_SENDER_ID?.trim();if(!apiKey||!secretKey)return{ok:false,code:"missing_credentials"};if(!senderId)return{ok:false,code:"sender_missing"};if(!SENDER.test(senderId))return{ok:false,code:"sender_invalid"};return{ok:true,config:{apiKey,secretKey,senderId}};}
export function beemSmsConfig():BeemSmsConfig|null{const readiness=smsConfigurationReadiness();return readiness.ok?readiness.config:null;}
export function smsDispatchEnabled(env:NodeJS.ProcessEnv=process.env):boolean{return env.SMS_DISPATCH_ENABLED?.trim().toLowerCase()==="on";}
