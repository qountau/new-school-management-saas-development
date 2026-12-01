/**
 * Tanzania-aware phone normalisation (E.164). Pure functions, unit-tested.
 * 0712 345 678 | 0712345678 | 255712345678 | +255712345678 -> +255712345678
 * Returns null when the input cannot be a sane Tanzanian/international number.
 */
export function normalizeToE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let v = raw.replace(/[\s\-().]/g, "");
  if (v.startsWith("00")) v = `+${v.slice(2)}`;
  if (v.startsWith("0")) v = `+255${v.slice(1)}`; // local Tanzanian format
  else if (v.startsWith("255")) v = `+${v}`;
  else if (!v.startsWith("+")) return null;
  if (!/^\+[1-9][0-9]{9,14}$/.test(v)) return null;
  return v;
}

/** Beem/Africa's Talking want the number as international without "+": 255712345678. */
export function toInternationalDigits(raw: string | null | undefined): string | null {
  const e164 = normalizeToE164(raw);
  return e164 ? e164.slice(1) : null;
}
