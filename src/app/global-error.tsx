"use client";

import { useEffect } from "react";

/**
 * Last-resort boundary, rendered when the ROOT LAYOUT itself throws.
 *
 * `src/app/error.tsx` renders inside the root layout and cannot help there: if the layout fails,
 * nothing it would have provided — providers, fonts, globals.css, the i18n context — exists. This
 * file is the framework's replacement for the whole document, so like
 * `src/components/ConfigurationRequired.tsx` it is self-contained and uses inline styles only.
 *
 * Configuration failures are handled earlier and far more precisely by `src/proxy.ts`, which runs
 * before any module is evaluated. What remains here is everything else: a genuine bug during
 * render. It names a digest so the matching Vercel log line can be found, and shows no stack
 * trace, no message and no configuration detail to the visitor.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // The digest is the only value that links this page to a server log entry. The message is
    // deliberately not logged here: it may quote a value from the environment.
    console.error("[global-error]", { digest: error.digest ?? null });
  }, [error.digest]);

  return (
    <html lang="en">
      <body style={{ margin: 0 }}>
        <main
          style={{
            fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif",
            background: "#F6F5F1",
            color: "#1C2B27",
            minHeight: "100dvh",
            display: "grid",
            placeItems: "center",
            padding: "2rem 1.25rem",
          }}
        >
          <div style={{ maxWidth: "26rem", textAlign: "center" }}>
            <h1 style={{ margin: 0, fontSize: "1.375rem", lineHeight: 1.3 }}>This page could not be loaded</h1>
            <p style={{ margin: "0.75rem 0 0", fontSize: "0.9375rem", lineHeight: 1.6, color: "#4A5A55" }}>
              Something went wrong on our side. Nothing you did caused this, and any saved work is
              unaffected. Please try again in a moment.
            </p>
            {error.digest && (
              <p style={{ margin: "1rem 0 0", fontSize: "0.75rem", color: "#6B7A75", fontFamily: "ui-monospace, Menlo, Consolas, monospace" }}>
                reference {error.digest}
              </p>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                marginTop: "1.25rem",
                padding: "0.5rem 1rem",
                fontSize: "0.875rem",
                fontWeight: 600,
                color: "#FFFFFF",
                background: "#176B5B",
                border: "none",
                borderRadius: "0.375rem",
                cursor: "pointer",
              }}
            >
              Try again
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
