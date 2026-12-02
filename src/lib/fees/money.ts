/**
 * Exact money arithmetic for the fee engine.
 *
 * Everything is BigInt "cents" (minor units, 2 decimals) so results are
 * bit-for-bit identical to PostgreSQL NUMERIC(14,2).  Percentages use
 * round-half-up, which equals PostgreSQL round(numeric, 2) for the
 * non-negative values the engine produces.
 */

export class FeeInputError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "FeeInputError";
  }
}

const DECIMAL = /^-?\d{1,12}(\.\d{1,2})?$/;

/** Strictly parse a decimal string/number with at most 2 fractional digits. */
export function toCents(value: string | number): bigint {
  const s = typeof value === "number" ? value.toFixed(2) : String(value).trim();
  if (!DECIMAL.test(s)) throw new FeeInputError(`Invalid money value: "${s}"`);
  const negative = s.startsWith("-");
  const [whole, frac = ""] = (negative ? s.slice(1) : s).split(".");
  const cents = BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
  return negative ? -cents : cents;
}

export function fromCents(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  return `${negative ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/**
 * Convert an exact decimal database value to the integer amount required by
 * AzamPay MNO checkout. This deliberately rejects fractional minor units,
 * non-positive values, and integers that JavaScript cannot represent exactly.
 * It must be used instead of parseFloat()/Math.round(), which can silently
 * alter a financial amount.
 */
export function toSafeWholeAmount(value: string): number {
  const cents = toCents(value);
  if (cents <= 0n) throw new FeeInputError("Payment amount must be positive");
  if (cents % 100n !== 0n) throw new FeeInputError("Payment amount must be a whole currency unit");
  const units = cents / 100n;
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new FeeInputError("Payment amount is too large");
  return Number(units);
}

export function minCents(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
export function maxCents(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** round_half_up(amount * pct / 100, 2).  `pct` has at most 2 decimals and is 0-100. */
export function percentOf(amountCents: bigint, pct: string): bigint {
  const pctCents = toCents(pct); // 12.5% -> 1250
  if (pctCents < 0n || pctCents > 10_000n) throw new FeeInputError("Percentage must be between 0 and 100");
  if (amountCents < 0n) throw new FeeInputError("Amount must not be negative");
  return (amountCents * pctCents + 5_000n) / 10_000n;
}
