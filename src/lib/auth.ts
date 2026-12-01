import "server-only";
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { pool } from "@/db";

/**
 * AUTHENTICATION ADAPTER (sandbox implementation).
 *
 * Production architecture uses Supabase Auth. Supabase cannot run in this
 * sandbox, so this file implements the same contract locally: users live in
 * `auth.users`, the session is a signed httpOnly cookie, and the rest of the
 * app only ever receives a verified user id (the equivalent of `auth.uid()`).
 *
 * When merging with the Supabase project, replace ONLY this file's functions
 * (createUser, verifyLogin, startSession, endSession, getSessionUserId,
 * getUserEmail, plus the password-reset helpers below) with supabase-js /
 * @supabase/ssr calls. No other file depends on how the session is stored.
 *
 * Sandbox additions beyond the original six functions:
 *   * password reset: requestPasswordReset / resetPassword (hashed tokens,
 *     single-use, 60 minutes) — replaced by GoTrue's reset flow in production;
 *   * the login throttle lives in auth.login_attempts (shared by every server
 *     instance), not in process memory;
 *   * the session cookie carries a session_version: bumping it on the user row
 *     invalidates every existing cookie at once (used by password reset).
 */

const SESSION_COOKIE = "sms_session";
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const RESET_MINUTES = 60;
/** Setup links for brand-new school owners stay valid longer than a normal reset (handed over by WhatsApp). */
export const OWNER_SETUP_MINUTES = 72 * 60;

function secret(): string {
  const s = process.env.AUTH_SECRET;
  if (!s || s.length < 32) throw new Error("AUTH_SECRET (>= 32 chars) is required");
  return s;
}

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt);
  return `scrypt:${salt.toString("hex")}:${key.toString("hex")}`;
}

async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  // Always do the same amount of work, even for unknown users.
  const [scheme, saltHex, keyHex] = (stored ?? "scrypt:00:00").split(":");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scryptAsync(password, Buffer.from(saltHex, "hex"));
  return stored !== null && expected.length === actual.length && timingSafeEqual(expected, actual);
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

// --- login throttle (database-backed, shared by all instances) --------------
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

async function clientKey(email: string): Promise<string> {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "local").split(",")[0]?.trim() ?? "local";
  return `${ip}|${email.toLowerCase()}`;
}

/** Records and checks a login attempt in one round trip; true = blocked. */
async function throttleHit(key: string): Promise<boolean> {
  const blocked = await pool.query<{ blocked: boolean; expired: boolean }>(
    `with cur as (select attempts, first_at from auth.login_attempts where key = $1 for update)
     select (exists (select 1 from cur) and now() - (select first_at from cur) < interval '10 minutes'
             and (select attempts from cur) >= $2) as blocked,
            (exists (select 1 from cur) and now() - (select first_at from cur) >= interval '10 minutes') as expired`,
    [key, MAX_ATTEMPTS],
  );
  if (blocked.rows[0]?.expired) {
    await pool.query("delete from auth.login_attempts where key = $1", [key]);
    return false;
  }
  return blocked.rows[0]?.blocked ?? false;
}

async function recordFailure(key: string): Promise<void> {
  await pool.query(
    `insert into auth.login_attempts (key, attempts, first_at) values ($1, 1, now())
     on conflict (key) do update set attempts = auth.login_attempts.attempts + 1`,
    [key],
  );
}

async function clearFailures(key: string): Promise<void> {
  await pool.query("delete from auth.login_attempts where key = $1", [key]);
}

export async function isRateLimited(email: string): Promise<boolean> {
  return throttleHit(await clientKey(email));
}

// --- public contract -------------------------------------------------------
export async function createUser(input: { email: string; password: string; fullName: string }): Promise<string | null> {
  const hash = await hashPassword(input.password);
  const res = await pool.query<{ id: string }>(
    `insert into auth.users (email, encrypted_password, raw_user_meta_data)
     values (lower($1), $2, jsonb_build_object('full_name', $3::text))
     on conflict (email) do nothing returning id`,
    [input.email.trim(), hash, input.fullName.trim()],
  );
  return res.rows[0]?.id ?? null; // null => email already registered
}

export async function verifyLogin(email: string, password: string): Promise<string | null> {
  const key = await clientKey(email);
  if (await throttleHit(key)) return null;
  const res = await pool.query<{ id: string; encrypted_password: string | null }>(
    "select id, encrypted_password from auth.users where email = lower($1)",
    [email.trim()],
  );
  const user = res.rows[0];
  const ok = await checkPassword(password, user?.encrypted_password ?? null);
  if (!user || !ok) {
    await recordFailure(key);
    return null;
  }
  await clearFailures(key);
  await pool.query("update auth.users set last_sign_in_at = now() where id = $1", [user.id]);
  return user.id;
}

export async function startSession(userId: string): Promise<void> {
  const res = await pool.query<{ session_version: number }>(
    "select session_version from auth.users where id = $1", [userId],
  );
  const v = res.rows[0]?.session_version ?? 0;
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${userId}.${v}.${exp}`;
  const jar = await cookies();
  jar.set(SESSION_COOKIE, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.COOKIE_INSECURE !== "1",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
}

export async function endSession(): Promise<void> {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  jar.delete("school_hint");
}

export async function getSessionUserId(): Promise<string | null> {
  const jar = await cookies();
  const raw = jar.get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  const [uid, ver, exp, sig] = raw.split(".");
  if (!uid || !ver || !exp || !sig) return null;
  const expected = Buffer.from(sign(`${uid}.${ver}.${exp}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (Number(exp) < Date.now() / 1000) return null;
  if (!/^[0-9a-f-]{36}$/.test(uid)) return null;
  // The cookie dies as soon as the server-side session_version moves on
  // (password reset). One cheap query per session read, cached per request by React.
  const res = await pool.query<{ session_version: number }>(
    "select session_version from auth.users where id = $1", [uid],
  );
  if (!res.rows[0] || res.rows[0].session_version !== Number(ver)) return null;
  return uid;
}

export async function getUserEmail(userId: string): Promise<string | null> {
  const res = await pool.query<{ email: string }>("select email from auth.users where id = $1", [userId]);
  return res.rows[0]?.email ?? null;
}

// --- password reset (sandbox; GoTrue owns this in production) ---------------
function hashToken(token: string): string {
  return createHmac("sha256", secret()).update(`reset:${token}`).digest("hex");
}

/** Returns the token ONCE so the caller can deliver it; null when no account exists. */
export async function requestPasswordReset(email: string, minutes: number = RESET_MINUTES): Promise<string | null> {
  const token = randomBytes(24).toString("base64url");
  const res = await pool.query<{ id: string }>(
    `update auth.users set password_reset_token = $2, password_reset_expires = now() + ($3::text)::interval
     where email = lower($1) returning id`,
    [email.trim(), hashToken(token), `${Math.max(1, Math.floor(minutes))} minutes`],
  );
  return res.rows[0] ? token : null;
}

/** Completes a reset: verifies the token, sets the password and logs out all sessions. */
export async function resetPassword(token: string, newPassword: string): Promise<boolean> {
  const hash = await hashPassword(newPassword);
  const res = await pool.query<{ id: string }>(
    `update auth.users
     set encrypted_password = $1, session_version = session_version + 1,
         password_reset_token = null, password_reset_expires = null
     where password_reset_token = $2 and password_reset_expires > now()
     returning id`,
    [hash, hashToken(token.trim())],
  );
  return res.rows.length > 0;
}

