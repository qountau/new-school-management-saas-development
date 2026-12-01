import { en } from "./en";
import { sw } from "./sw";

export type Lang = "en" | "sw";
export type Key = keyof typeof en;
export const LANGS: readonly Lang[] = ["en", "sw"] as const;
export const LANG_LABEL: Record<Lang, string> = { en: "English", sw: "Kiswahili" };

export function isLang(v: unknown): v is Lang {
  return v === "en" || v === "sw";
}

/** Untranslated Kiswahili keys fall back to English, never to a blank label. */
export function makeT(lang: Lang) {
  const dict: Partial<Record<Key, string>> = lang === "sw" ? sw : en;
  // We changed `key: Key` to `key: string` to allow hardcoded strings
  return (key: string, vars?: Record<string, string | number>): string => {
    const safeKey = key as Key;
    let s = dict[safeKey] ?? en[safeKey] ?? key; // Fallback to the raw string if translation is missing
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
    return s;
  };
}
export type T = ReturnType<typeof makeT>;

export function hasKey(k: string): k is Key {
  return k in en;
}