import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { auth } from "@/lib/better-auth";

/** Revoke the old session before a sensitive platform action; sign-in then requires password and TOTP again. */
export async function GET(request: Request) {
  await auth.api.signOut({ headers: await headers() });
  return NextResponse.redirect(new URL("/login?reauth=1", request.url), 303);
}
