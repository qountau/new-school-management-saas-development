/**
 * Section 5, cycle 2 — finding S5-08 (High): nothing stopped the database suites from running
 * against a real deployment.
 *
 * Scenario 9 of the Section 5 brief asks that test fingerprints prevent Production migration and
 * provider use. Migration did get a fingerprint (`checkDatabaseTargets` + `MIGRATION_ALLOW_...` in
 * cycle 1, finding S5-03). The suites did not. `npm run test:db` reads `DATABASE_URL` and writes:
 * it creates schools, invoices, payments and settlements, and its cleanup paths delete rows. A
 * developer with the Neon production connection string exported — the ordinary mistake, because
 * `.env.local` and the shell are the same process — would have run 700 writes against live data
 * with no prompt and no refusal. The suite is destructive by design; that is fine on a disposable
 * database and unacceptable on any other.
 *
 * This preload runs before every `tests/db/*` file (via `--import`) and refuses to start unless
 * the target is provably local/CI. It fails CLOSED: an unparseable or unset URL stops the run
 * rather than falling through to whatever the environment happens to hold.
 *
 * The refusal reason is safe to print: it names the endpoint family (`loopback`, `private`,
 * `remote`) and never the host, port, database name, user or password.
 */
import { pathToFileURL } from "node:url";

/** Hosts the suites may write to: loopback, the RFC 1918 private ranges, and CI's service name. */
const allowedHost = (rawHost) => {
  if (!rawHost) return false;
  // `URL.hostname` keeps the brackets on an IPv6 literal.
  const host = rawHost.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "postgres" || host.endsWith(".local")) return true;
  if (host === "::1" || host.startsWith("127.")) return true;
  // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  const m = /^172\.(\d{1,3})\./.exec(host);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
};

/**
 * @param {Record<string,string|undefined>} env
 * @returns {{ok:true} | {ok:false, code:string, family:string}}
 */
export function assertDisposableTarget(env = process.env) {
  const raw = env.DATABASE_URL;
  if (!raw) return { ok: false, code: "DATABASE_URL_missing", family: "none" };

  let host;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    // A malformed URL is not a disposable target. Never guess.
    return { ok: false, code: "DATABASE_URL_unparseable", family: "unknown" };
  }

  // An explicit opt-out exists for a container host that is private but not in the ranges above.
  // It is deliberately a long, deliberate phrase, never a boolean: a stray `=1` cannot enable it.
  if (env.ALLOW_NON_LOCAL_TEST_DB === "i-understand-this-database-is-disposable") {
    return { ok: true };
  }

  if (allowedHost(host)) return { ok: true };
  const family = /\.neon\.tech$/.test(host)
    ? "neon"
    : /^[a-z0-9-]+\.[a-z0-9-]+\.[a-z]{2,}$/.test(host)
      ? "remote-public"
      : "remote-other";
  return { ok: false, code: "DATABASE_URL_not_disposable", family };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const verdict = assertDisposableTarget();
  if (!verdict.ok) {
    console.error(
      `[test:db] refusing to run: ${verdict.code} (target family: ${verdict.family}).\n` +
        `[test:db] the database suites create and delete schools, invoices, payments and settlements.\n` +
        `[test:db] point DATABASE_URL at a disposable local or CI database, or set\n` +
        `[test:db] ALLOW_NON_LOCAL_TEST_DB=i-understand-this-database-is-disposable if you have confirmed it is disposable.`,
    );
    process.exit(1);
  }
}
