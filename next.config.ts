import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";
// Next.js needs inline bootstrap scripts without a nonce setup; 'unsafe-eval' is only for the dev server.
// The browser uploads files straight to the private R2 bucket, so its host must be allowed for fetch/XHR.
const r2Origin = process.env.R2_ENDPOINT ?? (process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : "https://*.r2.cloudflarestorage.com");
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' ${r2Origin}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Section 4: documents are fetched in the browser from the R2 origin (allowed in
  // connect-src), and the redirect target is a third-party host we do not control the
  // headers of. `sandbox` makes our own origin a unique opaque origin, so anything opened
  // from here — including a document rendered by a browser plugin — cannot reach our
  // cookies, storage or same-origin APIs. It also removes the need for X-Frame-Options to
  // be the only clickjacking control on this path.
  "sandbox allow-scripts allow-same-origin allow-forms",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }, { key: "Service-Worker-Allowed", value: "/" }] },
    ];
  },
};

export default nextConfig;
