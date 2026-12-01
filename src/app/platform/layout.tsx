import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Wordmark } from "@/components/shell/logo";
import { logout } from "@/app/actions/session";
import { requirePlatformAdmin } from "@/lib/context";
import { PlatformNav } from "./_components/nav";

// The console is private to the platform owner: never indexed, never linked from any school screen
// (the school app only shows a link to platform administrators) and every route re-checks the role.
export const metadata: Metadata = { title: "Platform console", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function PlatformLayout({ children }: { children: ReactNode }) {
  const ctx = await requirePlatformAdmin();
  return (
    <div className="min-h-dvh bg-canvas">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3 sm:px-8">
          <div className="flex items-center gap-3">
            <Wordmark />
            <span className="badge badge-info">Platform console</span>
          </div>
          <div className="flex items-center gap-3 text-[13px] text-muted">
            <span className="hidden sm:inline">{ctx.email}</span>
            {ctx.schools.length > 0 && <Link href="/dashboard" className="btn btn-secondary btn-sm">Open school app</Link>}
            <form action={logout}><button type="submit" className="btn btn-ghost btn-sm">Sign out</button></form>
          </div>
        </div>
        <div className="mx-auto max-w-6xl px-3 pb-2 sm:px-6"><PlatformNav /></div>
      </header>
      <main className="mx-auto max-w-6xl px-5 py-8 sm:px-8">{children}</main>
    </div>
  );
}
