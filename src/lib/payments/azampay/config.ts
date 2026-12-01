/**
 * AzamPay sandbox and production configuration.
 *
 * Verified against official docs (developerdocs.azampay.co.tz),
 * flexcodelabs/azampay (Node.js), trixa-tz/azampay (Dart),
 * and Golang-Tanzania/azampay (Go) SDKs.
 *
 * Hosts are allowlisted: the client refuses to call any host not in the list.
 */

export type AzamPayEnvironment = "sandbox" | "production";

export type AzamPayHosts = {
  /** Token/auth base URL. */
  authBaseUrl: string;
  /** Checkout/API base URL. */
  apiBaseUrl: string;
};

const HOSTS: Record<AzamPayEnvironment, AzamPayHosts> = {
  sandbox: {
    authBaseUrl: "https://authenticator-sandbox.azampay.co.tz",
    apiBaseUrl: "https://sandbox.azampay.co.tz",
  },
  production: {
    authBaseUrl: "https://authenticator.azampay.co.tz",
    apiBaseUrl: "https://checkout.azampay.co.tz",
  },
};

/** Credential set for AzamPay integration. */
export type AzamPayConfig = {
  environment: AzamPayEnvironment;
  appName: string;
  clientId: string;
  clientSecret: string;
  apiKey: string;
};

/** Verified API paths. See docs/payments/AZAMPAY_API_CONTRACT.md. */
export const AZAMPAY_PATHS = {
  /** POST — obtain access token (on the AUTH host). */
  token: "/AppRegistration/GenerateToken",
  /** POST — initiate MNO mobile-money checkout (on the API host). */
  mnoCheckout: "/azampay/mno/checkout",
  /** POST — initiate bank checkout (on the API host). DISABLED. */
  bankCheckout: "/azampay/bank/checkout",
  /** GET — query transaction status (on the API host). */
  transactionStatus: "/azampay/gettransactionstatus",
} as const;

/** Default request timeout (ms). */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Supported MNO providers for Tanzania. */
export const MNO_PROVIDERS = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"] as const;
export type MnoProvider = (typeof MNO_PROVIDERS)[number];

/** Supported bank providers for Tanzania (disabled until OTP flow is built). */
export const BANK_PROVIDERS = ["CRDB", "NMB"] as const;
export type BankProvider = (typeof BANK_PROVIDERS)[number];

export function isMnoProvider(s: string): s is MnoProvider {
  return (MNO_PROVIDERS as readonly string[]).includes(s);
}

/** Get the hosts for an environment. */
export function getHosts(env: AzamPayEnvironment): AzamPayHosts {
  return HOSTS[env];
}

/** Verify a URL origin is in the allowlist for the given environment. */
export function isAllowlistedHost(url: string, env: AzamPayEnvironment): boolean {
  try {
    const origin = new URL(url).origin;
    const allowed = HOSTS[env];
    return origin === new URL(allowed.authBaseUrl).origin || origin === new URL(allowed.apiBaseUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Convert an E.164 phone number (+255712345678) to the format AzamPay expects
 * (255712345678 — country code without the leading +).
 */
export function toAzamPayPhone(e164: string): string {
  return e164.replace(/^\+/, "");
}
