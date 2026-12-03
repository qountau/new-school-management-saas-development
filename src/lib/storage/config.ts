export type StorageConfigurationReadiness=
 |{ok:true;config:{endpoint:string;bucket:string;accessKeyId:string;secretAccessKey:string}}
 |{ok:false;code:"not_configured"|"configuration_incomplete"|"account_id_invalid"|"bucket_invalid"|"endpoint_invalid"|"endpoint_insecure"};

type Env=Record<string,string|undefined>;
const ACCOUNT=/^[a-f0-9]{32}$/i;
const BUCKET=/^(?=.{3,63}$)(?!.*\.\.)(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/** Parse storage settings without exposing credentials or accepting malformed provider targets. */
export function storageConfigurationReadiness(env:Env=process.env as Env):StorageConfigurationReadiness{
 const account=env.R2_ACCOUNT_ID?.trim()??"",accessKeyId=env.R2_ACCESS_KEY_ID?.trim()??"",secretAccessKey=env.R2_SECRET_ACCESS_KEY?.trim()??"",bucket=env.R2_BUCKET?.trim()??"",customEndpoint=env.R2_ENDPOINT?.trim()??"";
 const values=[account,accessKeyId,secretAccessKey,bucket,customEndpoint];
 if(values.every(v=>!v))return{ok:false,code:"not_configured"};
 if(!accessKeyId||!secretAccessKey||!bucket||(!account&&!customEndpoint))return{ok:false,code:"configuration_incomplete"};
 if(account&&!ACCOUNT.test(account))return{ok:false,code:"account_id_invalid"};
 if(!BUCKET.test(bucket))return{ok:false,code:"bucket_invalid"};
 let endpoint=customEndpoint||`https://${account}.r2.cloudflarestorage.com`;
 try{const parsed=new URL(endpoint);if(!/^https?:$/.test(parsed.protocol)||parsed.username||parsed.password||parsed.search||parsed.hash)throw new Error();
  if(parsed.protocol==="http:"&&(env.NODE_ENV!=="test"||!["127.0.0.1","localhost","::1"].includes(parsed.hostname)))return{ok:false,code:"endpoint_insecure"};
  endpoint=parsed.origin;
 }catch{return{ok:false,code:"endpoint_invalid"};}
 return{ok:true,config:{endpoint,bucket,accessKeyId,secretAccessKey}};
}
