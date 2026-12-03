import "server-only";
import { createHmac } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { nextCookies } from "better-auth/next-js";
import { PostgresDialect } from "kysely";
import { authPool } from "@/db/auth";
import { sendAuthEmail } from "@/lib/mail";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const baseURL = required("APP_URL").replace(/\/$/, "");
if (process.env.NODE_ENV === "production" && !baseURL.startsWith("https://")) {
  throw new Error("APP_URL must use HTTPS in production");
}
const secret = required("BETTER_AUTH_SECRET");
if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters");

export const auth = betterAuth({
  appName: "ShuleDesk",
  baseURL,
  logger:{level:"error",log:(level)=>console.error("[better-auth] operation failed",{level})},
  secret,
  database: { dialect: new PostgresDialect({ pool: authPool }), type: "postgres", casing: "camel", transaction: true, schemaName: "better_auth" },
  advanced: {
    database: { generateId: "uuid" },
    useSecureCookies: process.env.NODE_ENV === "production",
    cookiePrefix: "shuledesk",
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 10,
    maxPasswordLength: 128,
    requireEmailVerification: true,
    resetPasswordTokenExpiresIn: 60 * 60,
    revokeSessionsOnPasswordReset: true,
    onPasswordReset:async({user})=>{
      const row=(await authPool.query<{p:string|null}>(`select "verificationProvenance" as p from better_auth."user" where id=$1`,[user.id])).rows[0];
      if(row?.p==="owner_activation_pending") await authPool.query(`update better_auth."user" set "emailVerified"=true,"verificationProvenance"='owner_activation_email' where id=$1`,[user.id]);
    },
    sendResetPassword: async ({ user, token }) => {
      const url = `${baseURL}/reset/${encodeURIComponent(token)}`;
      await sendAuthEmail({
        to: user.email,
        subject: "Reset your ShuleDesk password",
        text: `Use this one-time link within 60 minutes: ${url}`,
        html: `<p>Use this one-time link within 60 minutes:</p><p><a href="${url}">Reset password</a></p>`,
      });
    },
  },
  emailVerification: {
    // Registration explicitly invokes sendVerificationEmail so delivery failure is observable.
    sendOnSignUp: false,
    sendOnSignIn: true,
    autoSignInAfterVerification: false,
    expiresIn: 60 * 60,
    sendVerificationEmail: async ({ user, url }) => sendAuthEmail({
      to: user.email,
      subject: "Verify your ShuleDesk email",
      text: `Verify your email within 60 minutes: ${url}`,
      html: `<p>Verify your email within 60 minutes:</p><p><a href="${url}">Verify email</a></p>`,
    }),
  },
  session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24, freshAge: 60 * 10 },
  rateLimit: { enabled: true, window: 60, max: 20, storage: "database" },
  plugins: [
    twoFactor({
      issuer: "ShuleDesk",
      twoFactorCookieMaxAge: 5 * 60,
      trustDeviceMaxAge: 0,
      accountLockout: { enabled: true, maxFailedAttempts: 8, durationSeconds: 15 * 60 },
    }),
    nextCookies(),
  ],
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          // Compatibility identity only: business FKs continue to use this UUID.
          // Better Auth exclusively owns passwords, sessions, verification and MFA.
          await authPool.query("select public.sync_better_auth_identity($1::uuid,$2,$3)", [user.id,user.email,user.name]);
        },
      },
      update: {
        after: async (user) => {
          await authPool.query("select public.sync_better_auth_identity($1::uuid,$2,$3)", [user.id,user.email,user.name]);
          if(user.emailVerified) await authPool.query(`update better_auth."user" set "verificationProvenance"='better_auth' where id=$1`,[user.id]);
        },
      },
    },
    session:{
      create:{
        before:async(session,context)=>{
          if(context?.path==="/two-factor/verify-totp"){
            const code=typeof context.body?.code==="string"?context.body.code:"";
            if(!/^\d{6}$/.test(code)) throw new APIError("BAD_REQUEST",{message:"Invalid two-factor code"});
            const digest=createHmac("sha256",secret).update(`totp:${session.userId}:${code}`).digest("hex");
            const consumed=(await authPool.query<{ok:boolean}>("select better_auth.consume_totp_code($1,$2,120) as ok",[session.userId,digest])).rows[0]?.ok;
            if(!consumed) throw new APIError("BAD_REQUEST",{message:"This two-factor code has already been used"});
          }
        },
        after:async(session,context)=>{
          const method=context?.path==="/two-factor/verify-totp"?"totp":context?.path==="/two-factor/verify-backup-code"?"backup_code":null;
          if(method)await authPool.query(`insert into better_auth.session_assurance(session_id,user_id,mfa_verified_at,method) values($1,$2,now(),$3) on conflict(session_id) do update set mfa_verified_at=excluded.mfa_verified_at,method=excluded.method`,[session.id,session.userId,method]);
        },
      },
    },
  },
});
