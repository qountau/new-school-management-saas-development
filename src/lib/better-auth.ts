import "server-only";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins";
import { nextCookies } from "better-auth/next-js";
import { PostgresDialect } from "kysely";
import { pool } from "@/db";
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
  secret,
  database: { dialect: new PostgresDialect({ pool }), type: "postgres", casing: "camel", transaction: true, schemaName: "better_auth" },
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
    revokeSessionsOnPasswordReset: true,
    resetPasswordTokenExpiresIn: 60 * 60,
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
    sendOnSignUp: true,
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
          await pool.query(
            `insert into auth.users (id, email, encrypted_password, raw_user_meta_data)
             values ($1::uuid, lower($2), null, jsonb_build_object('full_name',$3::text))
             on conflict (id) do update set email=excluded.email`,
            [user.id, user.email, user.name],
          );
        },
      },
      update: {
        after: async (user) => {
          await pool.query("update auth.users set email=lower($2) where id=$1::uuid", [user.id, user.email]);
        },
      },
    },
  },
});
