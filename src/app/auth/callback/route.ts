import { NextRequest, NextResponse } from "next/server";
import { exchangeAuthCode } from "@/lib/auth";

const SAFE_NEXT = new Set(["/dashboard", "/join", "/reset/update"]);

/** Supabase PKCE callback for email verification and password recovery. */
export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code") ?? "";
  const requested = req.nextUrl.searchParams.get("next") ?? "/dashboard";
  const next = SAFE_NEXT.has(requested) ? requested : "/dashboard";
  if (!code || !(await exchangeAuthCode(code))) {
    return NextResponse.redirect(new URL("/login?auth_error=1", req.url));
  }
  return NextResponse.redirect(new URL(next, req.url));
}
