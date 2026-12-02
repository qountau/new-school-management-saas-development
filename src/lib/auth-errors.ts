export type AuthFailureCategory="duplicate"|"mail_configuration"|"mail_transport"|"database_schema"|"configuration"|"unexpected";
export function classifyAuthFailure(error:unknown):AuthFailureCategory{
 const e=error as {code?:unknown;status?:unknown;statusCode?:unknown;message?:unknown;name?:unknown};
 const code=typeof e?.code==="string"?e.code:"";const message=typeof e?.message==="string"?e.message:"";
 if(/USER_ALREADY_EXISTS|EMAIL.*EXISTS|DUPLICATE/i.test(code)||/user already exists|email.*already/i.test(message))return"duplicate";
 if(/SMTP_|MAIL_FROM|email delivery is unavailable/i.test(message))return"mail_configuration";
 if(/ECONN|ETIMEDOUT|EAUTH|ENOTFOUND|mail transport|sendmail/i.test(`${code} ${message}`))return"mail_transport";
 if(/relation .* does not exist|schema|permission denied|database|postgres|connection terminated/i.test(message))return"database_schema";
 if(/AUTH_DATABASE_URL|BETTER_AUTH_SECRET|APP_URL|required/i.test(message))return"configuration";
 return"unexpected";
}
