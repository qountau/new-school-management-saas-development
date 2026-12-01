/**
 * Backwards-compatible entry point.  The implementation now lives in
 * src/lib/fees/ and mirrors the SQL function public.compute_fee_lines()
 * (P1-9, P1-13, P1-14).  Import from "@/lib/fees" in new code.
 */
export * from "./fees";
