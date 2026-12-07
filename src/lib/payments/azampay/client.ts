/**
 * AzamPay API client — server-only, typed, verified against official docs.
 *
 * Verified endpoints (see docs/payments/AZAMPAY_API_CONTRACT.md):
 *   Token:     POST {authHost}/AppRegistration/GenerateToken
 *   MNO:       POST {apiHost}/azampay/mno/checkout
 *   Status:    GET  {apiHost}/azampay/gettransactionstatus?pgReferenceId=X&bankName=Y
 *   Bank:      POST {apiHost}/azampay/bank/checkout (DISABLED)
 *
 * Design rules:
 *   - Token cache with expiry skew (refresh 30s before actual expiry).
 *   - Concurrent requests share one in-flight token fetch (coalescing).
 *   - Tokens are never logged.
 *   - No `any` — strong TypeScript throughout.
 *   - Zero retries on POST (no documented idempotency).
 *   - One retry on GET (transient network).
 *   - Normalized, redacted errors — never leak credentials.
 *   - Host allowlisting per environment.
 */

import {
  type AzamPayConfig,
  AZAMPAY_PATHS,
  getHosts,
  REQUEST_TIMEOUT_MS,
  type MnoProvider,
} from "./config";
import type {
  MnoCheckoutRequest,
  MnoCheckoutResponse,
  TransactionStatusRequest,
  TransactionStatusResponse,
  OrderOutcome,
} from "./types";
import {
  AzamPaySchemaError,
  mapAzamPayStatus, extractAmount, extractReference,
  parseMnoCheckoutResponse, parseTokenEnvelope, parseTransactionStatusResponse,
  transactionReferenceMatches,
} from "./types";

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class AzamPayError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  constructor(message: string, code = "", statusCode?: number) {
    super(message);
    this.name = "AzamPayError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Token Cache
// ---------------------------------------------------------------------------

type CachedToken = {
  accessToken: string;
  /** Absolute expiry time in ms since epoch. */
  expiresAt: number;
};

const tokenCache = new Map<string, CachedToken>();
const tokenInflight = new Map<string, Promise<CachedToken>>();
const TOKEN_EXPIRY_SKEW_MS = 30_000;

async function fetchToken(cfg: AzamPayConfig): Promise<CachedToken> {
  const hosts = getHosts(cfg.environment);
  const url = `${hosts.authBaseUrl}${AZAMPAY_PATHS.token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appName: cfg.appName,
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
      }),
      signal: controller.signal,
      cache: "no-store",
    });

    const text = await res.text();
    if (!res.ok) {
      throw new AzamPayError(
        `Token request failed (HTTP ${res.status})`,
        String(res.status),
        res.status,
      );
    }

    let json: ReturnType<typeof parseTokenEnvelope>;
    try {
      json = parseTokenEnvelope(JSON.parse(text) as unknown);
    } catch (error) {
      const message = error instanceof AzamPaySchemaError
        ? "Invalid token response schema"
        : "Invalid token response (not JSON)";
      throw new AzamPayError(message, "parse-error", res.status);
    }

    const accessToken = json.data.accessToken;
    const providerExpiry = Date.parse(json.data.expire);
    if (!Number.isFinite(providerExpiry)) {
      throw new AzamPayError("Token response has invalid expiry", "invalid-expiry", res.status);
    }
    const expiresAt = providerExpiry - TOKEN_EXPIRY_SKEW_MS;
    if (expiresAt <= Date.now()) {
      throw new AzamPayError("Token response expiry is not usable", "invalid-expiry", res.status);
    }

    return { accessToken, expiresAt };
  } catch (e) {
    if (e instanceof AzamPayError) throw e;
    const err = e as Error;
    throw new AzamPayError(
      err.name === "AbortError"
        ? "Token request timed out"
        : `Token request failed: ${err.message}`,
      "network-error",
    );
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(cfg: AzamPayConfig): Promise<string> {
  const cacheKey = `${cfg.environment}:${cfg.clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken;

  const inflight = tokenInflight.get(cacheKey);
  if (inflight) return (await inflight).accessToken;

  const promise = fetchToken(cfg)
    .then((token) => { tokenCache.set(cacheKey, token); tokenInflight.delete(cacheKey); return token; })
    .catch((err) => { tokenInflight.delete(cacheKey); throw err; });
  tokenInflight.set(cacheKey, promise);
  return (await promise).accessToken;
}

export function clearTokenCache(cfg: AzamPayConfig): void {
  tokenCache.delete(`${cfg.environment}:${cfg.clientId}`);
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

function assertConfig(cfg: AzamPayConfig): void {
  if (!cfg.appName || !cfg.clientId || !cfg.clientSecret || !cfg.apiKey) {
    throw new AzamPayError("AzamPay credentials are incomplete", "config-error");
  }
}

async function apiCall<T>(
  cfg: AzamPayConfig,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  queryString?: string,
  retries = 0,
): Promise<T> {
  assertConfig(cfg);
  const token = await getToken(cfg);
  const hosts = getHosts(cfg.environment);
  const url = `${hosts.apiBaseUrl}${path}${queryString ? `?${queryString}` : ""}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-API-Key": cfg.apiKey,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: "no-store",
    });

    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      const value = text ? JSON.parse(text) as unknown : {};
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
      parsed = value as Record<string, unknown>;
    } catch {
      throw new AzamPayError(`Invalid JSON response (HTTP ${res.status})`, "parse-error", res.status);
    }

    if (!res.ok) {
      const msg = typeof parsed.message === "string" ? parsed.message : `HTTP ${res.status}`;
      throw new AzamPayError(msg, String(res.status), res.status);
    }

    // AzamPay wraps some responses with { success: false, message: ... }
    if (parsed.success === false) {
      throw new AzamPayError(
        typeof parsed.message === "string" ? parsed.message : "AzamPay returned success=false",
        "api-error", res.status,
      );
    }

    return parsed as T;
  } catch (e) {
    // FINDING S5-07: the method is the whole safety distinction. A GET polls state and can be
    // safely repeated; a POST checkout is a mobile-money push, and repeating it delivers a second
    // USSD/app prompt, i.e. charges the payer twice. The previous code checked only `retries > 0`,
    // which was correct at the current call sites purely by accident of their default arguments.
    if (e instanceof AzamPayError) {
      if (method === "GET" && retries > 0 && e.code === "network-error") {
        return apiCall<T>(cfg, method, path, body, queryString, retries - 1);
      }
      throw e;
    }
    const err = e as Error;
    const wrapped = new AzamPayError(
      err.name === "AbortError" ? "Request timed out" : `AzamPay unreachable: ${err.message}`,
      "network-error",
    );
    if (method === "GET" && retries > 0) {
      return apiCall<T>(cfg, method, path, body, queryString, retries - 1);
    }
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Initiate an MNO mobile-money push checkout.
 * AzamPay sends a USSD/app prompt to the payer's phone.
 *
 * IMPORTANT: No callback_url is supported. Status must be polled.
 */
export async function mnoCheckout(
  cfg: AzamPayConfig,
  input: MnoCheckoutRequest,
): Promise<MnoCheckoutResponse> {
  // Validate provider
  const validProviders: readonly string[] = ["Airtel", "Tigo", "Halopesa", "Azampesa", "Mpesa"];
  if (!validProviders.includes(input.provider)) {
    throw new AzamPayError(`Unsupported provider: ${input.provider}`, "validation-error");
  }
  // Validate phone format (must be country-code prefixed, no +)
  if (!/^[0-9]{9,15}$/.test(input.accountNumber)) {
    throw new AzamPayError("Invalid account number format (must be digits only, country-code prefixed)", "validation-error");
  }
  // Validate externalId length
  if (!input.externalId || input.externalId.length > 128) {
    throw new AzamPayError("externalId is required and must be ≤128 characters", "validation-error");
  }

  const response = await apiCall<unknown>(cfg, "POST", AZAMPAY_PATHS.mnoCheckout, {
    accountNumber: input.accountNumber,
    amount: input.amount,
    currency: input.currency,
    provider: input.provider,
    externalId: input.externalId,
    additionalProperties: input.additionalProperties ?? {},
  });
  try {
    return parseMnoCheckoutResponse(response);
  } catch {
    throw new AzamPayError("Invalid checkout response schema", "parse-error");
  }
}

/**
 * Query the status of a transaction.
 * Used for server-side polling (AzamPay MNO checkout has no webhook callback).
 */
export async function transactionStatus(
  cfg: AzamPayConfig,
  params: TransactionStatusRequest,
): Promise<TransactionStatusResponse> {
  if (!params.pgReferenceId || !params.bankName) {
    throw new AzamPayError("pgReferenceId and bankName are required", "validation-error");
  }
  const qs = `pgReferenceId=${encodeURIComponent(params.pgReferenceId)}&bankName=${encodeURIComponent(params.bankName)}`;
  const raw = await apiCall<unknown>(cfg, "GET", AZAMPAY_PATHS.transactionStatus, undefined, qs, 1);
  let response: TransactionStatusResponse;
  try {
    response = parseTransactionStatusResponse(raw);
  } catch {
    throw new AzamPayError("Invalid transaction status response schema", "parse-error");
  }
  if (!transactionReferenceMatches(response, params.pgReferenceId)) {
    throw new AzamPayError("Transaction status reference mismatch", "reference-mismatch");
  }
  return response;
}

/**
 * Verify that credentials are valid by attempting a token generation.
 * This is the correct connectivity test — proves appName + clientId + clientSecret work.
 */
export async function testConnectivity(cfg: AzamPayConfig): Promise<boolean> {
  try {
    const token = await fetchToken(cfg);
    return !!token.accessToken;
  } catch {
    return false;
  }
}

// Re-export for convenience
export { mapAzamPayStatus, extractAmount, extractReference };
export type { OrderOutcome };
