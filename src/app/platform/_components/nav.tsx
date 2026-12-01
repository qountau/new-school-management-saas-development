"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const ITEMS = [
  { href: "/platform", label: "Overview", exact: true },
  { href: "/platform/schools", label: "Schools" },
  { href: "/platform/schools/new", label: "New school" },
  { href: "/platform/audit", label: "Audit log" },
];

export function PlatformNav() {
  const path = usePathname();
  const current = [...ITEMS].reverse().find((i) => (i.exact ? path === i.href : path === i.href || path.startsWith(i.href + "/")));
  return (
    <nav aria-label="Platform sections" className="flex gap-1 overflow-x-auto">
      {ITEMS.map((i) => (
        <Link key={i.href} href={i.href} prefetch={false} aria-current={current?.href === i.href ? "page" : undefined}
          className={`whitespace-nowrap rounded-md px-3 py-1.5 text-[13.5px] font-medium ${current?.href === i.href ? "bg-sage text-brand" : "text-muted hover:text-ink"}`}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
