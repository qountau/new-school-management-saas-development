import { BRAND } from "@/lib/brand";

export function LogoMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="shrink-0">
      <rect width="32" height="32" rx="8" fill="#176B5B" />
      <path d="M8 10.5c2.6-.9 5.4-.6 8 1.1 2.6-1.7 5.4-2 8-1.1v10.8c-2.6-.9-5.4-.6-8 1.1-2.6-1.7-5.4-2-8-1.1V10.5Z" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M16 11.6v10.8" stroke="#C58B3C" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

export function Wordmark({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <LogoMark />
      <span className={`collapsible-label text-[17px] font-semibold tracking-[-0.02em] ${collapsed ? "w-0 opacity-0" : "w-auto opacity-100"}`}>{BRAND.name}</span>
    </span>
  );
}