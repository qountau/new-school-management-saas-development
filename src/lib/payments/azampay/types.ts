/**
 * AzamPay API types — verified against official docs and multiple SDKs.
 * See docs/payments/AZAMPAY_API_CONTRACT.md for the full contract.
 */

import type { MnoProvider, BankProvider } from "./config";

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

/** Token request body. */
export type TokenRequest = {
  appName: string;
  clientId: string;
  clientSecret: string;
};

/** Token response from AzamPay (wrapped in envelope). */
export type TokenEnvelope = {
  data: {
    accessToken: string;
    /** ISO 8601 datetime string (NOT a number of seconds). */
    expire: string;
  };
  success: boolean;
  message: string;
  code: string | number;
  statusCode: number;
};

// ---------------------------------------------------------------------------
// MNO (Mobile Money) Checkout
// ---------------------------------------------------------------------------

export type MnoCheckoutRequest = {
  /** Customer mobile number, country-code prefixed WITHOUT + (e.g. "255712345678"). */
  accountNumber: string;
  /** Amount in whole currency units (e.g. 50000 for TZS 50,000). */
  amount: number;
  /** ISO 4217 currency code. Currently only "TZS". */
  currency: string;
  /** Mobile operator. Enum: Airtel, Tigo, Halopesa, Azampesa, Mpesa. */
  provider: MnoProvider;
  /** Unique transaction reference from our system. Max 128 ASCII chars. */
  externalId: string;
  /** Optional passthrough metadata. */
  additionalProperties?: Record<string, unknown>;
};

/** Successful MNO checkout response. */
export type MnoCheckoutResponse = {
  success: boolean;
  transactionId: string | null;
  message: string | null;
};

// ---------------------------------------------------------------------------
// Bank Checkout (DISABLED — pending OTP flow)
// ---------------------------------------------------------------------------

export type BankCheckoutRequest = {
  merchantAccountNumber: string;
  merchantMobileNumber: string;
  merchantName?: string;
  amount: number;
  currencyCode: string;
  provider: BankProvider;
  otp: string;
  referenceId: string;
  additionalProperties?: Record<string, unknown>;
};

export type BankCheckoutResponse = {
  success: boolean;
  transactionId: string | null;
  message: string | null;
};

// ---------------------------------------------------------------------------
// Transaction Status
// ---------------------------------------------------------------------------

export type TransactionStatusRequest = {
  /** Transaction ID from checkout or disbursement response. */
  pgReferenceId: string;
  /** The MNO/bank name used (e.g. "Airtel", "CRDB"). */
  bankName: string;
};

export type TransactionStatusResponse = {
  success: boolean;
  data?: Array<{
    /** Transaction status. Known values from SDKs:
     *  "SUCCESS", "FAILED", "PENDING", "REVERSED", "EXPIRED"
     */
    status?: string;
    transactionId?: string;
    amount?: string | number;
    currency?: string;
    referenceId?: string;
    message?: string;
    /** Provider reference / receipt number. */
    pgReferenceId?: string;
  }>;
  message?: string;
};

// ---------------------------------------------------------------------------
// Normalized Outcome
// ---------------------------------------------------------------------------

export type OrderOutcome = "paid" | "processing" | "failed" | "unknown";

export function mapAzamPayStatus(status: string): OrderOutcome {
  const s = status.toUpperCase().trim();
  switch (s) {
    case "SUCCESS":
    case "COMPLETED":
    case "PAID":
      return "paid";
    case "PENDING":
    case "INITIATED":
    case "PROCESSING":
    case "AWAITING_PAYMENT":
      return "processing";
    case "FAILED":
    case "EXPIRED":
    case "CANCELLED":
    case "REVERSED":
      return "failed";
    default:
      return "unknown";
  }
}

/** Extract the confirmed amount from a status response data entry. */
export function extractAmount(resp: TransactionStatusResponse): string | null {
  const entry = resp.data?.[0];
  if (!entry) return null;
  const v = entry.amount;
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (typeof v === "number") return String(v);
  return null;
}

/** Extract the provider reference from a status response. */
export function extractReference(resp: TransactionStatusResponse): string | null {
  const entry = resp.data?.[0];
  return entry?.pgReferenceId ?? entry?.transactionId ?? null;
}
