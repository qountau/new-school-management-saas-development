import "server-only";
import { headers } from "next/headers";
import { auth } from "@/lib/better-auth";

/** Better Auth is the only production authentication protocol. */
export async function registerUser(input: { email: string; password: string; fullName: string }): Promise<string | null> {
  try {
    const result = await auth.api.signUpEmail({
      body: { email: input.email.trim().toLowerCase(), password: input.password, name: input.fullName.trim(), callbackURL: "/login?verified=1" },
      headers: await headers(),
    });
    return result.user.id;
  } catch {
    return null;
  }
}

export async function verifyLogin(email: string, password: string): Promise<string | null> {
  try {
    const result = await auth.api.signInEmail({
      body: { email: email.trim().toLowerCase(), password, callbackURL: "/dashboard", rememberMe: true },
      headers: await headers(),
    });
    if ("twoFactorRedirect" in result && result.twoFactorRedirect) return "mfa-required";
    return result.user.id;
  } catch {
    return null;
  }
}

/** Session cookies are issued atomically by Better Auth's Next.js integration. */
export async function startSession(_userId: string): Promise<void> {}

export async function endSession(): Promise<void> {
  await auth.api.signOut({ headers: await headers() });
}

export async function getSessionUserId(): Promise<string | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  return session?.user.id ?? null;
}

export async function getUserEmail(userId: string): Promise<string | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  return session?.user.id === userId ? session.user.email : null;
}

export async function getAuthAssurance(userId: string): Promise<{ twoFactorEnabled: boolean; fresh: boolean } | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session || session.user.id !== userId) return null;
  const user = session.user as typeof session.user & { twoFactorEnabled?: boolean };
  return {
    twoFactorEnabled: user.twoFactorEnabled === true,
    fresh: Date.now() - new Date(session.session.createdAt).getTime() <= 10 * 60 * 1000,
  };
}

export async function requestPasswordReset(email: string): Promise<null> {
  await auth.api.requestPasswordReset({
    body: { email: email.trim().toLowerCase(), redirectTo: "/reset" },
    headers: await headers(),
  });
  return null;
}

export async function resetPassword(token: string, newPassword: string): Promise<boolean> {
  try {
    await auth.api.resetPassword({ body: { token: token.trim(), newPassword } });
    return true;
  } catch {
    return false;
  }
}

/** Platform provisioning creates the Better Auth credential and mails verification. */
export async function createUser(input: { email: string; password: string; fullName: string }): Promise<string | null> {
  return registerUser(input);
}

/** Never return recovery secrets to an administrator; delivery is email-only. */
export async function createPasswordSetupLink(email: string): Promise<null> {
  await requestPasswordReset(email);
  return null;
}

export async function isRateLimited(_email: string): Promise<boolean> {
  return false; // Better Auth enforces the shared database-backed endpoint limiter.
}
