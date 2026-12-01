/**
 * Lightweight localisation. English source strings are the keys; Kiswahili
 * translations live in ./sw.ts. Any missing translation falls back to English,
 * so the UI never shows empty labels.
 */
export type Locale = "en" | "sw";
export const LOCALES: { value: Locale; label: string }[] = [
  { value: "en", label: "English" },
  { value: "sw", label: "Kiswahili" },
];

export function isLocale(v: unknown): v is Locale {
  return v === "en" || v === "sw";
}

export function translate(messages: Record<string, string>, key: string, vars?: Record<string, string | number>): string {
  let out = messages[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
}


