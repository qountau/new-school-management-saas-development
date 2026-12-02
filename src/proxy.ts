import { NextResponse, type NextRequest } from "next/server";

/** Better Auth validates sessions at each authorization boundary; no token refresh middleware is needed. */
export function proxy(_request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
