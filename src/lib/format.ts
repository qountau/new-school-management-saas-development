import type { Lang } from "@/lib/i18n";
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export type FormatSettings = { currency: string; dateFormat: string; timezone: string };
const DEFAULT_TZ = "Africa/Dar_es_Salaam";

const MONTHS: Record<Lang, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  sw: ["Jan", "Feb", "Mac", "Apr", "Mei", "Jun", "Jul", "Ago", "Sep", "Okt", "Nov", "Des"],
};

/** Money arrives from PostgreSQL NUMERIC as a string; it is only formatted here, never computed with. */
export function formatMoney(value: string | number | null | undefined, currency = "TZS", lang: Lang = "en"): string {
  const n = Number(value ?? 0);
  const whole = Number.isInteger(n);
  return new Intl.NumberFormat(lang === "sw" ? "sw-TZ" : "en-TZ", {
    style: "currency", currency, currencyDisplay: "code",
    minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2,
  }).format(n).replace(/\u00a0/g, " ");
}

export function formatNumber(value: number | string, lang: Lang = "en"): string {
  return new Intl.NumberFormat(lang === "sw" ? "sw-TZ" : "en-TZ").format(Number(value));
}

export function formatPercent(part: number, whole: number): string {
  return whole <= 0 ? "—" : `${Math.round((part / whole) * 100)}%`;
}

/** Accepts a SQL date string ("YYYY-MM-DD") or a Date and renders it in the school's format. */
export function formatDate(value: string | Date | null | undefined, format = "dd/MM/yyyy", lang: Lang = "en", tz = DEFAULT_TZ): string {
  if (!value) return "—";
  let y: number, m: number, d: number;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    [y, m, d] = value.split("-").map(Number) as [number, number, number];
  } else {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .format(new Date(value)).split("-").map(Number);
    [y, m, d] = parts as [number, number, number];
  }
  const dd = String(d).padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  switch (format) {
    case "MM/dd/yyyy": return `${mm}/${dd}/${y}`;
    case "yyyy-MM-dd": return `${y}-${mm}-${dd}`;
    case "d MMM yyyy": return `${d} ${MONTHS[lang][m - 1]} ${y}`;
    default: return `${dd}/${mm}/${y}`;
  }
}

export function formatDateTime(value: string | Date | null | undefined, format: string, lang: Lang, tz = DEFAULT_TZ): string {
  if (!value) return "—";
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
  return `${formatDate(value, format, lang, tz)} ${time}`;
}

/**
 * Today's date in the school's timezone as YYYY-MM-DD.
 *
 * `at` exists so the boundary can be tested without waiting for 21:00 UTC. Production callers pass
 * only the timezone; the clock is not a parameter anyone should thread through the app.
 */
export function todayIn(tz = DEFAULT_TZ, at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Tanzanian numbers: +255 712 345 678. Other numbers are returned unchanged. */
export function formatPhone(value: string | null | undefined): string {
  if (!value) return "—";
  const m = /^\+255(\d{3})(\d{3})(\d{3})$/.exec(value);
  return m ? `+255 ${m[1]} ${m[2]} ${m[3]}` : value;
}

/**
 * Normalises a Tanzanian mobile number to E.164 (`+255XXXXXXXXX`), or null when it is not one.
 *
 * Section 6 finding S6-01. The previous rule stripped only spaces, parentheses and hyphens and
 * then anchored on `\+?255` or `0`. That silently rejected two formats people actually write and
 * both providers actually emit:
 *
 *   `+255 (0) 712 345 678`   the country code and the trunk prefix together — common in forms
 *   `00255 712 345 678`      the ITU international access prefix — what some phones dial
 *
 * "Silently rejected" is the important part: the field is optional, so a guardian saved with a
 * number in either shape simply had no phone. No error, no missing-data banner — an SMS that is
 * never sent to a parent who believes they gave a number.
 *
 * The accepted grammar, in order: an optional `+` or `00` international prefix, then the country
 * code 255 with an optional trunk `0` after it, OR a bare trunk `0`; then nine digits beginning
 * 6 or 7 (the Tanzanian mobile ranges). Separators are ignored anywhere. Anything else is null,
 * because a plausible-looking wrong number is worse than an empty one.
 */
export function normalizeTzPhone(raw: string): string | null {
  const digits = raw.replace(/[\s()\-.]/g, "");
  // `+255…`, `00255…` or `255…`: an international prefix, with or without the trunk 0 that people
  // sometimes leave in after the country code.
  const intl = /^(?:\+|00)?2550?([67]\d{8})$/.exec(digits);
  if (intl) return `+255${intl[1]}`;
  // A bare national number: `0XXXXXXXXX`, with the trunk prefix.
  const local = /^0([67]\d{8})$/.exec(digits);
  return local ? `+255${local[1]}` : null;
}

export function fullName(s: { first_name: string; middle_name?: string | null; last_name: string }): string {
  return [s.first_name, s.middle_name, s.last_name].filter(Boolean).join(" ");
}

export function initials(name: string): string {
  const p = name.trim().split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] ?? "") + (p.length > 1 ? (p[p.length - 1]?.[0] ?? "") : "")).toUpperCase() || "?";
}

/** The last `n` month keys ("YYYY-MM") ending with the month of `today`. */
export function monthKeys(today: string, n: number): string[] {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

export function monthLabel(key: string, lang: Lang): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  return `${MONTHS[lang][m - 1]} ${String(y).slice(2)}`;
}

export function shortDay(date: string, lang: Lang): string {
  const [, m, d] = date.split("-").map(Number) as [number, number, number];
  return `${d} ${MONTHS[lang][m - 1]}`;
}

/** Tailwind class name merger */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Convert text to a URL-friendly slug */
export function slugify(text: string): string {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-") // Replace spaces with -
    .replace(/[^\w-]+/g, "") // Remove all non-word chars
    .replace(/--+/g, "-"); // Replace multiple - with single -
}

/** Add or subtract days from a date string (YYYY-MM-DD) */
export function shiftDate(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split("T")[0] as string;
}