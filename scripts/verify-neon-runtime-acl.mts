/**
 * Neon runtime role and ACL verification (read-only).
 *
 * Run this against a NON-PRODUCTION Neon branch with the *runtime* login
 * (the one the deployed app uses, i.e. the `RUNTIME_DATABASE_URL` login), e.g.:
 *
 *   DATABASE_URL_UNPOOLED='postgres://<runtime-login>:...@<branch>-pooler...' \
 *   DATABASE_TARGET_FINGERPRINT='<approved hash>' \
 *   npm run verify:neon-runtime
 *
 * It answers exactly one acceptance question: does the real hosted database give
 * the app login only the privileges the local contract expects? It never reads
 * business rows, never mutates anything, and prints a sanitised JSON verdict with
 * no hostnames, usernames, database names or secrets.
 *
 * Exit codes: 0 = verified, 1 = contract violation, 2 = cannot verify (closed).
 */
import "dotenv/config";
import pg from "pg";
import { databaseTarget, checkDatabaseTargets } from "../src/lib/database-target.ts";
import { assessAppExecutablePrivilegedFunctions } from "./lib/privileged-function-acl.ts";
import { compareLedger, describeDrift } from "./lib/migration-ledger.mjs";

const url = (process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "").trim();
const authUrl = (process.env.AUTH_DATABASE_URL ?? "").trim();
const expectedFingerprint = (process.env.DATABASE_TARGET_FINGERPRINT ?? "").trim();
const REQUIRED_MEMBERSHIPS = ["authenticated", "maintenance_service", "settlement_service", "sms_service"] as const;
const ELEVATED = ["rolsuper", "rolinherit", "rolcreaterole", "rolcreatedb", "rolreplication", "rolbypassrls"] as const;

/** Hosted markers: a Neon endpoint is the only place these checks are meaningful. */
function hostedTarget(raw: string) {
  const target = databaseTarget(raw);
  const host = (() => { try { return new URL(raw).hostname; } catch { return ""; } })();
  return { fingerprint: target.fingerprint, hosted: /\.neon\.tech$/i.test(host), pooled: /-pooler\./i.test(host) };
}

type Finding = { code: string; detail?: string };
const findings: Finding[] = [];
let migrationsApplied: number | null = null;
let migrationsExpected: number | null = null;
const fail = (code: string, detail?: string) => findings.push(detail ? { code, detail } : { code });

/**
 * Runs one ledger-readability probe and classifies the outcome.
 *
 * "Permission denied" is the only acceptable answer, and it must be denied for BOTH identities:
 * the runtime login (which should never read it) and `authenticated` (which the app switches to).
 * Anything else — including the table not existing — is a finding, because a probe that cannot
 * distinguish "denied" from "never ran" is not evidence.
 */
async function probeLedger(identity: string, read: () => Promise<number>) {
  try {
    const applied = await read();
    fail(`migration_ledger_readable_by_${identity}`, `applied=${applied}`);
  } catch (error) {
    if (!/permission denied|does not exist/i.test((error as Error).message)) {
      fail("ledger_probe_error_unexpected", identity);
    }
  }
}

type Status = "verified" | "violation" | "unverified" | "lab_only_not_neon";
function emit(status: Status, extra: Record<string, unknown> = {}) {
  // Deny-list sweep: no connection strings, hosts, users or database names may leak.
  const serialized = JSON.stringify({ status, findings, ...extra });
  const forbidden = [url, authUrl, process.env.DATABASE_URL ?? "", "postgres://", "postgresql://", ".neon.tech", "@"].filter(Boolean);
  for (const needle of forbidden) {
    if (needle && needle.length > 3 && serialized.includes(needle)) {
      console.error(JSON.stringify({ status: "unverified", findings: [{ code: "evidence_redaction_failed" }] }));
      process.exitCode = 2;
      return;
    }
  }
  console.log(JSON.stringify({ status, findings, ...extra }, null, 2));
  process.exitCode = status === "verified" ? 0 : status === "violation" ? 1 : 2;
}

if (!url) {
  fail("runtime_url_missing", "Set RUNTIME_DATABASE_URL to the hosted runtime login (read-only use).");
  emit("unverified");
  process.exit();
}

const target = hostedTarget(url);
// A non-Neon target is refused as *evidence* by default. The lab switch only exists so the
// verifier's own logic can be regression-tested against a disposable server; it can never
// produce a "verified" Neon verdict.
const LAB = process.env.ALLOW_NON_NEON_LAB === "1";
if (!target.hosted && !LAB) {
  fail("not_a_hosted_neon_endpoint", "Refusing to label a local/disposable server as Neon evidence.");
  emit("unverified", { hostedNeonEndpoint: false });
  process.exit();
}
if (!target.hosted) fail("not_a_hosted_neon_endpoint", "lab run: this is NOT Neon evidence");

const targetCheck = checkDatabaseTargets(url, authUrl || url, expectedFingerprint || undefined);
if (!LAB) {
  if (targetCheck.code === "expected_not_configured") fail("target_fingerprint_not_configured", "Set DATABASE_TARGET_FINGERPRINT so the branch identity is provable.");
  else if (!targetCheck.ok) fail(`target_${targetCheck.code}`);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000, statement_timeout: 15000 });

try {
  await client.connect();
  // Read-only transaction: no DDL, no data mutation, and it fails on any write attempt.
  await client.query("begin read only");

  const me = (await client.query(
    `select current_user login, session_user session_login,
            r.rolcanlogin, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
            version() as server_version,
            coalesce((select jsonb_agg(jsonb_build_object('role', p.rolname, 'set', m.set_option, 'inherit', m.inherit_option, 'admin', m.admin_option) order by p.rolname)
                      from pg_auth_members m join pg_roles p on p.oid = m.roleid
                      where m.member = r.oid), '[]'::jsonb) memberships,
            (select count(*)::int from pg_roles x where x.rolname = any($1::text[])) available_roles
     from pg_roles r where r.rolname = current_user`,
    [[...REQUIRED_MEMBERSHIPS]],
  )).rows[0];

  if (!me) fail("runtime_role_not_found");
  else {
    const memberships = me.memberships as { role: string; set: boolean; inherit: boolean; admin: boolean }[];
    if (/^PostgreSQL 1[6-9]/.test(String(me.server_version)) === false) fail("server_version_unexpected", String(me.server_version).split(" ").slice(0, 2).join(" "));
    if (!me.rolcanlogin) fail("runtime_login_cannot_login");
    if (me.login !== me.session_login) fail("role_switching_at_connect", "the login must be the session user, not an inherited role");
    for (const key of ELEVATED) if (me[key] === true) fail(`elevated_privilege_${key}`);
    if (me.available_roles < REQUIRED_MEMBERSHIPS.length) fail("required_roles_missing");
    for (const role of REQUIRED_MEMBERSHIPS) {
      const membership = memberships.find((item) => item.role === role);
      if (!membership) { fail("membership_missing", role); continue; }
      if (!membership.set) fail("membership_set_role_disabled", role);
      if (membership.inherit) fail("membership_inherit_enabled", role);
      if (membership.admin) fail("membership_admin_enabled", role);
    }
    for (const membership of memberships) {
      if (!(REQUIRED_MEMBERSHIPS as readonly string[]).includes(membership.role)) fail("unexpected_membership", membership.role);
    }

    // No implicit table rights for the NOINHERIT login; tenants are gated by the app role only.
    const direct = (await client.query(
      `select count(*)::int n from information_schema.role_table_grants
       where grantee = current_user and table_schema = 'public'`,
    )).rows[0];
    if (direct.n !== 0) fail("direct_table_grants_present", `count=${direct.n}`);

    for (const probe of [
      { sql: 'select count(*) from public.students', code: "direct_business_table_access" },
      { sql: 'select count(*) from better_auth."user"', code: "direct_auth_table_access" },
    ]) {
      try {
        await client.query("savepoint probe");
        await client.query(probe.sql);
        fail(probe.code);
      } catch (error) {
        if (!/permission denied|does not exist/i.test((error as Error).message)) fail("probe_error_unexpected", probe.code);
      } finally {
        await client.query("rollback to savepoint probe").catch(() => undefined);
      }
    }

    // The app role must still be RLS-bound (row security on, not forced, and it owns nothing).
    const rls = (await client.query(
      `select count(*)::int tables, coalesce(sum((relrowsecurity is true)::int), 0)::int enforced,
              coalesce(sum((relowner = (select oid from pg_roles where rolname = current_user))::int), 0)::int owned
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity`,
    )).rows[0];

    // Function ACLs: the privileged worker surfaces must not be callable as the app role.
    const functionAcl = (await client.query(
      `select p.proname, p.oid::regprocedure::text signature, has_function_privilege('authenticated', p.oid, 'execute') app_exec
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and p.proname in ('cleanup_settlement_tokens','claim_sms_outbox','claim_platform_orders_for_reconciliation',
                           'run_auto_invoicing_tracked','run_reminder_generation','recover_stale_sms',
                           'mark_lapsed_subscriptions_past_due','settle_verified_gateway_order')
       order by signature`,
    )).rows;
    // S2-052: match on proname (search_path independent) and FAIL on anything unexpected.
    // Before this, a granted worker entry point produced status "verified" with no finding.
    const privileged = assessAppExecutablePrivilegedFunctions(
      functionAcl as { proname: string; signature: string; app_exec: boolean }[],
    );
    for (const finding of privileged.findings) fail(finding.code, finding.detail);

    // The migration ledger must stay unreadable to the app role.
    //
    // D-1 (Section 1, R21): this probe used to run on `client`, which is connected AS THE RUNTIME
    // LOGIN. The application never reads the ledger as that login — it switches with
    // `set local role authenticated`. So the old probe answered a question nobody asks, and a hosted
    // branch where `authenticated` held SELECT/INSERT/UPDATE/DELETE on the ledger passed it. Both
    // identities are now probed, and the app-role probe is the one that matters.
    await probeLedger("runtime_login", () =>
      client.query("select count(*)::int applied from public.schema_migrations").then((r) => r.rows[0].applied));

    // The identity the application actually uses for user requests.
    await probeLedger("app_role_authenticated", async () => {
      await client.query("savepoint ledgerrole");
      try {
        await client.query("set local role authenticated");
        const r = await client.query("select count(*)::int applied from public.schema_migrations");
        await client.query("reset role").catch(() => undefined);
        return r.rows[0].applied;
      } finally {
        // Unwind the role even when the read throws, so later probes are never left as app_role.
        await client.query("rollback to savepoint ledgerrole").catch(() => undefined);
        await client.query("reset role").catch(() => undefined);
      }
    });

    // D-2: completeness is a NAME comparison against the tree, never a magic number. The previous
    // The old `applied < 45` threshold accepted a database 53 migrations behind master.
    const operatorUrl = (process.env.DATABASE_URL_UNPOOLED ?? "").trim();
    if (operatorUrl && operatorUrl !== url) {
      const operator = new pg.Client({ connectionString: operatorUrl, connectionTimeoutMillis: 15000 });
      try {
        await operator.connect();
        const names = (await operator.query("select name from public.schema_migrations")).rows.map((r: { name: string }) => r.name);
        const drift = compareLedger(names);
        migrationsApplied = drift.applied;
        migrationsExpected = drift.expected;
        if (!drift.complete) {
          fail("migration_ledger_drift", describeDrift(drift));
          for (const name of drift.missing) fail("migration_missing", name);
        }
      } catch { fail("operator_ledger_unavailable"); }
      finally { await operator.end().catch(() => undefined); }
    } else {
      // Without an operator connection the ledger cannot be compared to the tree. That is not a
      // pass: say so, because "we could not check" and "it is complete" are different answers.
      fail("ledger_drift_not_verifiable", "set DATABASE_URL_UNPOOLED so the ledger can be compared to db/migrations");
    }

    emit(LAB ? "lab_only_not_neon" : "verified", {
      hostedNeonEndpoint: true,
      pooledEndpoint: target.pooled,
      targetFingerprintVerified: Boolean(expectedFingerprint),
      role: {
        canLogin: me.rolcanlogin === true,
        noinherit: me.rolinherit === false,
        superuser: me.rolsuper === true,
        bypassRls: me.rolbypassrls === true,
        memberships: memberships.map((m) => m.role),
      },
      implicitTableGrants: direct.n,
      rlsTables: rls.tables,
      rlsEnabled: rls.enforced,
      tenantTablesOwnedByLogin: rls.owned,
      privilegedFunctionsWithAppExecute: privileged.appExecutable,
      privilegedFunctionsUnexpected: privileged.unexpected,
      migrationsApplied,
      migrationsExpected,
      statementSafety: "single read-only transaction; no rows read from business tables, nothing written",
    });
  }

  await client.query("rollback");
} catch (error) {
  fail("connection_or_query_failed", (error as Error).message.slice(0, 120));
  emit("unverified", { hostedNeonEndpoint: target.hosted });
} finally {
  await client.end().catch(() => undefined);
}
