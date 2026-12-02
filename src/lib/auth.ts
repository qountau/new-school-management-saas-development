import "server-only";
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { pool } from "@/db";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

/**
 * AUTHENTICATION ADAPTER.
 *
 * Production uses Supabase Auth with @supabase/ssr cookie handling. The local
 * PostgreSQL/scrypt adapter remains available only for isolated development and
 * tests (`AUTH_PROVIDER=local`, never accepted in production).
 *
 * Required production variables: AUTH_PROVIDER=supabase,
 * NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, and (for platform
 * owner provisioning only) SUPABASE_SERVICE_ROLE_KEY.
 *
 * The local adapter keeps users in the disposable `auth.users` shim and adds:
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

function provider(): "local" | "supabase" {
  const configured = process.env.AUTH_PROVIDER?.trim().toLowerCase();
  const selected = configured || (process.env.NEXT_PUBLIC_SUPABASE_URL ? "supabase" : "local");
  if (selected !== "local" && selected !== "supabase") throw new Error("AUTH_PROVIDER must be local or supabase");
  if (process.env.NODE_ENV === "production" && selected !== "supabase") {
    throw new Error("[FATAL] Production authentication requires AUTH_PROVIDER=supabase");
  }
  return selected;
}

export function usesSupabaseAuth(): boolean {
  return provider() === "supabase";
}

function supabaseSettings() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anon) throw new Error("Supabase Auth is not configured");
  return { url, anon };
}

async function supabaseServer() {
  const { url, anon } = supabaseSettings();
  const jar = await cookies();
  return createServerClient(url, anon, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (items) => {
        try {
          for (const { name, value, options } of items) jar.set(name, value, options);
        } catch {
          // Server Components cannot always mutate cookies. Route handlers and
          // Server Actions can; proxy.ts refreshes sessions for page requests.
        }
      },
    },
  });
}

function supabaseAdmin() {
  const { url } = supabaseSettings();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is required for owner provisioning");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

function appUrl() {
  const value = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  if (process.env.NODE_ENV === "production" && !value.startsWith("https://")) {
    throw new Error("APP_URL must use HTTPS in production");
  }
  return value;
}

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
const WINDOW_SECONDS = 10 * 60;
const MAX_ATTEMPTS = 8;

async function clientKey(email: string): Promise<string> {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "local").split(",")[0]?.trim() ?? "local";
  // Never retain an email address or IP in throttle storage.
  return createHmac("sha256", secret()).update(`${ip}|${email.trim().toLowerCase()}`).digest("hex");
}

async function rateLimitCall<T>(sql: string, params: unknown[]): Promise<T | undefined> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role maintenance_service");
    const row = (await client.query(sql, params)).rows[0] as T | undefined;
    await client.query("commit");
    return row;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Records and checks a login attempt in one transaction; true = blocked. */
async function throttleHit(key: string): Promise<boolean> {
  const row = await rateLimitCall<{ blocked: boolean }>(
    "select public.auth_login_is_blocked($1,$2,$3) as blocked",
    [key, MAX_ATTEMPTS, WINDOW_SECONDS],
  );
  return row?.blocked ?? false;
}

async function recordFailure(key: string): Promise<void> {
  await rateLimitCall("select public.auth_login_record_failure($1,$2)", [key, WINDOW_SECONDS]);
}

async function clearFailures(key: string): Promise<void> {
  await rateLimitCall("select public.auth_login_clear($1)", [key]);
}

export async function isRateLimited(email: string): Promise<boolean> {
  return throttleHit(await clientKey(email));
}

// --- public contract -------------------------------------------------------
/** Provisioned by a platform administrator. Public registration uses registerUser. */
export async function createUser(input: { email: string; password: string; fullName: string }): Promise<string | null> {
  if (provider() === "supabase") {
    const { data, error } = await supabaseAdmin().auth.admin.createUser({
      email: input.email.trim().toLowerCase(),
      password: input.password,
      email_confirm: false,
      user_metadata: { full_name: input.fullName.trim() },
    });
    if (error) {
      if (/already|registered|exists/i.test(error.message)) return null;
      throw new Error(`Could not provision account: ${error.code ?? "auth-error"}`);
    }
    return data.user?.id ?? null;
  }
  const hash = await hashPassword(input.password);
  const res = await pool.query<{ id: string }>(
    `insert into auth.users (email, encrypted_password, raw_user_meta_data)
     values (lower($1), $2, jsonb_build_object('full_name', $3::text))
     on conflict (email) do nothing returning id`,
    [input.email.trim(), hash, input.fullName.trim()],
  );
  return res.rows[0]?.id ?? null; // null => email already registered
}

/** Public sign-up: Supabase owns email verification and the session cookie. */
export async function registerUser(input: { email: string; password: string; fullName: string }): Promise<string | null> {
  if (provider() === "local") return createUser(input);
  const auth = await supabaseServer();
  const { data, error } = await auth.auth.signUp({
    email: input.email.trim().toLowerCase(),
    password: input.password,
    options: {
      data: { full_name: input.fullName.trim() },
      emailRedirectTo: `${appUrl()}/auth/callback?next=/join`,
    },
  });
  if (error) {
    if (/already|registered|exists/i.test(error.message)) return null;
    throw new Error(`Registration failed: ${error.code ?? "auth-error"}`);
  }
  return data.user?.id ?? null;
}

export async function verifyLogin(email: string, password: string): Promise<string | null> {
  if (provider() === "supabase") {
    const key = await clientKey(email);
    if (await throttleHit(key)) return null;
    const auth = await supabaseServer();
    const { data, error } = await auth.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    if (error || !data.user) {
      await recordFailure(key);
      return null;
    }
    await clearFailures(key);
    return data.user.id;
  }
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
  // Supabase signInWithPassword/signUp already wrote the SSR session cookies.
  if (provider() === "supabase") return;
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
  if (provider() === "supabase") {
    const auth = await supabaseServer();
    await auth.auth.signOut({ scope: "local" });
  }
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  jar.delete("school_hint");
}

export async function exchangeAuthCode(code: string): Promise<boolean> {
  if (provider() !== "supabase" || !code) return false;
  const auth = await supabaseServer();
  const { error } = await auth.auth.exchangeCodeForSession(code);
  return !error;
}

export async function getSessionUserId(): Promise<string | null> {
  if (provider() === "supabase") {
    // getUser validates the access token with Supabase Auth; getSession alone is
    // intentionally not trusted for authorization.
    const auth = await supabaseServer();
    const { data, error } = await auth.auth.getUser();
    return error ? null : data.user?.id ?? null;
  }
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
  if (provider() === "supabase") {
    const auth = await supabaseServer();
    const { data, error } = await auth.auth.getUser();
    return !error && data.user?.id === userId ? data.user.email ?? null : null;
  }
  const res = await pool.query<{ email: string }>("select email from auth.users where id = $1", [userId]);
  return res.rows[0]?.email ?? null;
}

// --- password reset (sandbox; GoTrue owns this in production) ---------------
function hashToken(token: string): string {
  return createHmac("sha256", secret()).update(`reset:${token}`).digest("hex");
}

/** Returns the token ONCE so the caller can deliver it; null when no account exists. */
export async function requestPasswordReset(email: string, minutes: number = RESET_MINUTES): Promise<string | null> {
  if (provider() === "supabase") {
    const auth = await supabaseServer();
    // Supabase deliberately returns an enumeration-safe response. The emailed
    // link enters /auth/callback, exchanges its PKCE code, then opens the update form.
    await auth.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo: `${appUrl()}/auth/callback?next=/reset/update`,
    });
    return null;
  }
  const token = randomBytes(24).toString("base64url");
  const res = await pool.query<{ id: string }>(
    `update auth.users set password_reset_token = $2, password_reset_expires = now() + ($3::text)::interval
     where email = lower($1) returning id`,
    [email.trim(), hashToken(token), `${Math.max(1, Math.floor(minutes))} minutes`],
  );
  return res.rows[0] ? token : null;
}

/** Platform-owner setup link. In production the service API mints a hashed,
 * single-use recovery token; no password or service key leaves the server. */
export async function createPasswordSetupLink(email: string): Promise<string | null> {
  if (provider() === "local") {
    const token = await requestPasswordReset(email, OWNER_SETUP_MINUTES);
    return token ? `${appUrl()}/reset/${token}` : null;
  }
  const { data, error } = await supabaseAdmin().auth.admin.generateLink({
    type: "recovery",
    email: email.trim().toLowerCase(),
    options: { redirectTo: `${appUrl()}/reset/update` },
  });
  if (error) return null;
  const hash = data.properties?.hashed_token;
  return hash ? `${appUrl()}/reset/${encodeURIComponent(hash)}` : null;
}

/** Completes a reset: verifies the token, sets the password and logs out all sessions. */
export async function resetPassword(token: string, newPassword: string): Promise<boolean> {
  if (provider() === "supabase") {
    const auth = await supabaseServer();
    if (token !== "session-recovery") {
      const verified = await auth.auth.verifyOtp({ token_hash: token.trim(), type: "recovery" });
      if (verified.error) return false;
    }
    const updated = await auth.auth.updateUser({ password: newPassword });
    if (updated.error) return false;
    // Invalidate all other refresh tokens after a credential change. The new
    // password is set first; signOut(global) then requires a fresh login.
    await auth.auth.signOut({ scope: "global" });
    return true;
  }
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

