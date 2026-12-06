/**
 * Provision the restricted runtime login (the one RUNTIME_DATABASE_URL points at).
 *
 * Why this exists: the contract below used to be created *only* by an inline
 * `psql` block inside .github/workflows/ci.yml, so on a developer machine or a
 * fresh hosted branch `npm run migrate` produced a complete schema but no
 * runtime login at all. `tests/db/runtime-role-contract.test.mjs` then failed
 * with an error that looked like a test problem rather than a missing setup step.
 * This script makes that setup step reproducible and idempotent.
 *
 * The contract (identical to .github/workflows/ci.yml and asserted by
 * tests/db/runtime-role-contract.test.mjs):
 *   - a LOGIN role, direct (not inherited)
 *   - NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS
 *   - member of exactly authenticated / maintenance_service / settlement_service /
 *     sms_service, each with SET true, INHERIT false
 *   - zero direct table grants in public
 *
 * Usage:
 *   DATABASE_URL_UNPOOLED=postgres://operator@host/db \
 *   RUNTIME_DATABASE_URL=postgres://app_runtime:secret@host/db \
 *     npm run db:provision-runtime
 *
 * The operator connection needs CREATEROLE. Nothing is written to disk and the
 * password is never printed.
 */
import "dotenv/config";
import pg from "pg";

const DOCUMENTED_ROLES = ["authenticated", "maintenance_service", "settlement_service", "sms_service"];
const ELEVATED = ["rolsuper", "rolinherit", "rolcreaterole", "rolcreatedb", "rolreplication", "rolbypassrls"];

const operatorUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
const runtimeUrl = process.env.RUNTIME_DATABASE_URL;

function die(message, hint) {
  console.error(`\n  FAILED: ${message}`);
  if (hint) console.error(`\n  ${hint}`);
  console.error();
  process.exit(1);
}

if (!runtimeUrl) die("RUNTIME_DATABASE_URL is required", "It must point at the login you want to provision.");
if (!operatorUrl) die("DATABASE_URL_UNPOOLED is required", "Use the owner/operator connection (not the runtime login).");

let target;
try {
  target = new URL(runtimeUrl);
} catch {
  die("RUNTIME_DATABASE_URL is not a valid connection string");
}

const loginRole = decodeURIComponent(target.username);
const loginPassword = decodeURIComponent(target.password);
const database = decodeURIComponent(target.pathname.replace(/^\//, "")) || "";

// Role names are interpolated into DDL (they cannot be bound as parameters), so
// they are validated here and additionally quoted with %I below.
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(loginRole)) {
  die(`runtime login "${loginRole}" is not a safe unquoted identifier`, "Use lowercase letters, digits and underscores.");
}
if (!database) die("RUNTIME_DATABASE_URL has no database name");
if (loginRole === decodeURIComponent(new URL(operatorUrl).username)) {
  die("RUNTIME_DATABASE_URL and the operator connection are the same role",
      "The runtime login must be a separate restricted role, never the owner.");
}

const operator = new pg.Client({ connectionString: operatorUrl, connectionTimeoutMillis: 15000 });

try {
  await operator.connect();
} catch (error) {
  die(`cannot connect as operator: ${error.message}`);
}

try {
  const { rows: [me] } = await operator.query("select current_user, current_database(), rolsuper from pg_roles where rolname = current_user");
  if (!me) die("operator identity not readable");
  console.log(`  operator: ${me.current_user}   target database: ${me.current_database}`);
  console.log(`  runtime login to provision: ${loginRole}\n`);

  // 1. Confirm the *database* is migrated before touching any grant.
  //    Important: pg_roles is CLUSTER-wide, so on a server that already hosts a
  //    migrated database the four roles exist even inside a brand-new empty one.
  //    A role-existence check therefore passes vacuously and the script reports
  //    OK against a database with no schema at all — which it did, once, in
  //    testing. The ledger is the correct probe: it is per-database.
  const { rows: [schema] } = await operator.query(
    "select to_regclass('public.schema_migrations') is not null as migrated",
  );
  if (!schema.migrated) {
    die("this database has no public.schema_migrations — it has not been migrated",
        "Run `npm run migrate` (with DATABASE_URL_UNPOOLED pointing at THIS database) and try again.\n"
        + "  Note the roles are cluster-wide, so they can exist here without the schema doing so.");
  }
  const { rows: found } = await operator.query(
    "select rolname from pg_roles where rolname = any($1::text[])",
    [DOCUMENTED_ROLES],
  );
  const missing = DOCUMENTED_ROLES.filter((r) => !found.some((f) => f.rolname === r));
  if (missing.length) {
    die(`documented roles missing: ${missing.join(", ")}`,
        "Run `npm run migrate` against this database first — the application roles come from the migrations.");
  }
  const { rows: [{ applied }] } = await operator.query("select count(*)::int applied from public.schema_migrations");
  console.log(`  [1/4] database migrated (${applied} migrations); documented roles present`);

  // 2. Create or correct the login role. ALTER covers the case where it already
  //    exists with the wrong attributes; both branches are idempotent.
  const { rows: [existing] } = await operator.query(
    "select rolname from pg_roles where rolname = $1",
    [loginRole],
  );
  if (existing) {
    await operator.query(
      `alter role ${await quoteIdent(operator, loginRole)} with login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls`,
    );
    console.log(`  [2/4] login role existed — attributes corrected (NOINHERIT, no elevated privileges)`);
  } else {
    await operator.query(
      `create role ${await quoteIdent(operator, loginRole)} with login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls`,
    );
    console.log(`  [2/4] login role created (NOINHERIT, no elevated privileges)`);
  }
  if (loginPassword) {
    // The password is quoted server-side by quote_literal, so it is never
    // concatenated raw and never printed.
    await operator.query(`alter role ${await quoteIdent(operator, loginRole)} with password ${await literal(operator, loginPassword)}`);
    console.log(`  [2/4] password set from RUNTIME_DATABASE_URL (not printed)`);
  } else {
    console.log(`  [2/4] no password in RUNTIME_DATABASE_URL — left unchanged (fine for IAM/peer auth)`);
  }

  // 3. Exactly the four documented memberships, with SET true / INHERIT false.
  //    Revoke first so a stray extra membership cannot survive a re-run, then
  //    re-grant the documented set.
  const { rows: current } = await operator.query(
    `select p.rolname from pg_auth_members m
       join pg_roles p on p.oid = m.roleid
       join pg_roles u on u.oid = m.member
      where u.rolname = $1`,
    [loginRole],
  );
  for (const { rolname } of current) {
    if (!DOCUMENTED_ROLES.includes(rolname)) {
      await operator.query(`revoke ${await quoteIdent(operator, rolname)} from ${await quoteIdent(operator, loginRole)}`);
      console.log(`  [3/4] revoked unexpected membership: ${rolname}`);
    }
  }
  const roleList = [];
  for (const role of DOCUMENTED_ROLES) roleList.push(await quoteIdent(operator, role));
  await operator.query(
    `grant ${roleList.join(", ")} to ${await quoteIdent(operator, loginRole)} with inherit false, set true`,
  );
  console.log(`  [3/4] memberships granted: ${DOCUMENTED_ROLES.join(", ")} (set true, inherit false)`);

  // 4. The contract requires zero direct table grants: a NOINHERIT login with its
  //    own grants would bypass the RLS-bound application roles entirely.
  const { rows: direct } = await operator.query(
    `select table_schema, table_name, string_agg(privilege_type, ',' order by privilege_type) privileges
       from information_schema.role_table_grants
      where grantee = $1
      group by 1, 2
      order by 1, 2`,
    [loginRole],
  );
  if (direct.length) {
    console.error(`\n  FAILED: the runtime login holds ${direct.length} direct table grant(s), which break the contract.`);
    for (const row of direct.slice(0, 20)) console.error(`    ${row.table_schema}.${row.table_name}: ${row.privileges}`);
    if (direct.length > 20) console.error(`    ... and ${direct.length - 20} more`);
    console.error("\n  Revoke them so access flows only through the RLS-bound roles:");
    for (const row of direct) {
      console.error(`    revoke all on ${row.table_schema}.${row.table_name} from ${loginRole};`);
    }
    console.error();
    process.exitCode = 1;
  } else {
    console.log(`  [4/4] zero direct table grants`);
  }

  if (process.exitCode === 1) process.exit();

  // 5. Re-assert the function grants the payment path needs by name.
  //
  // The public payment page calls public_gateway_order() and
  // public_platform_order() as the *session user*, because the pool connects as
  // this NOINHERIT login and the call happens before any `set local role`.
  // (Section 3 F1 removed the gateway_order_config() grant: it returns provider
  // credentials, and the only pre-role caller now reads payment_gateways inside
  // withUser instead.) Those grants were previously
  // applied only by migration 20261203000049, which discovers the login at
  // migration time -- so on a brand-new cluster (CI) the login is created after
  // the migrations have run and the grants were never applied at all. Doing it
  // here makes provisioning order-independent. Idempotent; safe to re-run.
  try {
    const { rows: [{ n }] } = await operator.query("select public.reassert_runtime_login_grants() n");
    console.log(`  [5/5] runtime login function grants re-asserted (${n} login${n === 1 ? "" : "s"})`);
  } catch (error) {
    die(`could not re-assert runtime login function grants: ${error.message}`);
  }

  const { rows: [final] } = await operator.query(
    `select r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
            (select count(*)::int from pg_auth_members m where m.member = r.oid) memberships
       from pg_roles r where r.rolname = $1`,
    [loginRole],
  );
  const problems = [];
  if (!final.rolcanlogin) problems.push("cannot log in");
  for (const key of ELEVATED) if (final[key] === true) problems.push(key);
  if (final.memberships !== DOCUMENTED_ROLES.length) problems.push(`expected ${DOCUMENTED_ROLES.length} memberships, found ${final.memberships}`);
  if (problems.length) {
    die(`contract still violated after provisioning: ${problems.join("; ")}`);
  }

  console.log(`\n  OK: ${loginRole} satisfies the runtime role contract.`);
  console.log(`  Verify with:  node --import tsx --test tests/db/runtime-role-contract.test.mjs\n`);
} catch (error) {
  die(error.message);
} finally {
  await operator.end().catch(() => undefined);
}

/** Server-side identifier quoting, so no role name is ever concatenated raw. */
async function quoteIdent(client, name) {
  const { rows: [{ ident }] } = await client.query("select quote_ident($1) ident", [name]);
  return ident;
}

/** Server-side literal quoting for the password. */
async function literal(client, value) {
  const { rows: [{ lit }] } = await client.query("select quote_literal($1) lit", [value]);
  return lit;
}
