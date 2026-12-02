export type MailReadiness={ok:true}|{ok:false;code:"missing_configuration"|"invalid_port"};

/** Validate only presence/shape. Provider/domain and actual delivery require an external acceptance test. */
export function mailConfigurationReadiness(env:NodeJS.ProcessEnv=process.env):MailReadiness{
  const required=[env.SMTP_HOST,env.SMTP_USER,env.SMTP_PASSWORD,env.MAIL_FROM];
  if(required.some(value=>!value?.trim())||!env.SMTP_PORT?.trim())return{ok:false,code:"missing_configuration"};
  const port=Number(env.SMTP_PORT);
  if(!Number.isInteger(port)||port<1||port>65535)return{ok:false,code:"invalid_port"};
  return{ok:true};
}
