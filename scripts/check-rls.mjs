// Deployment gate: verifies the real application role and its database-enforced
// tenant boundary. Complements (does not replace) tests/db/security.test.mjs,
// which performs realistic cross-tenant read/write attacks with fixtures.
//
//   DATABASE_URL=... DB_APP_ROLE=authenticated node scripts/check-rls.mjs
import "dotenv/config";
import pg from "pg";

const role = process.env.DB_APP_ROLE;
const failures = [];
if (!process.env.DATABASE_URL) failures.push("DATABASE_URL is not set.");
if (!role || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) failures.push("DB_APP_ROLE is missing or invalid.");
if (failures.length) {
  console.error("RLS CHECK FAILED\n - " + failures.join("\n - "));
  process.exit(1);
}

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const q = async (sql, params = []) => (await c.query(sql, params)).rows;
const quoteIdent = (s) => `"${s.replaceAll('"', '""')}"`;

// Explicit release-critical domains plus every current tenant table discovered
// from the schema. Names here intentionally mirror the product requirements.
const requiredSensitive = [
  "schools", "students", "guardians", "student_guardians", "school_memberships",
  "fee_structures", "fee_items", "fee_categories", "invoices", "invoice_items",
  "payment_allocations", "payments", "receipts", "payment_reversals",
  "payment_gateways", "gateway_orders", "gateway_events", "message_outbox",
  "reminder_log", "uploaded_files", "audit_logs", "financial_adjustments",
  "platform_subscription_invoices", "platform_subscription_payments", "platform_receipts",
  "platform_checkout_orders", "platform_checkout_events", "unmatched_payments",
];

try {
  const connection = (await q(`select current_user as name,
    (select rolsuper from pg_roles where rolname=current_user) as super,
    (select rolbypassrls from pg_roles where rolname=current_user) as bypass`))[0];
  const app = (await q(`select oid, rolsuper, rolbypassrls,
    pg_has_role(current_user, oid, 'MEMBER') as can_assume
    from pg_roles where rolname=$1`, [role]))[0];
  console.log(`connection=${connection.name}; app_role=${role}`);
  if (!app) failures.push(`Role "${role}" does not exist.`);
  else {
    if (app.rolsuper || app.rolbypassrls) failures.push(`Role "${role}" is SUPERUSER/BYPASSRLS.`);
    if (!app.can_assume) failures.push(`Connection role cannot assume "${role}".`);
  }

  const existing = new Set((await q(
    "select tablename from pg_tables where schemaname='public'",
  )).map((r) => r.tablename));
  for (const table of requiredSensitive) {
    if (!existing.has(table)) failures.push(`Required sensitive table public.${table} is missing.`);
  }

  const tenantTables = (await q(`
    select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname='public' and c.relkind='r'
       and exists (select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='school_id' and not a.attisdropped)
     order by c.relname`));
  for (const t of tenantTables) {
    if (!t.relrowsecurity) failures.push(`RLS is disabled on tenant table public.${t.relname}.`);
  }

  const testTables = [...new Set([
    ...requiredSensitive.filter((t) => existing.has(t)),
    ...tenantTables.map((t) => t.relname),
  ])].sort();

  if (app) {
    await c.query("begin");
    try {
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000000',true)");
      await c.query("select set_config('request.jwt.claim.role','authenticated',true)");

      for (const table of testTables) {
        const canSelect = (await q("select has_table_privilege(current_user,$1,'SELECT') as ok", [`public.${table}`]))[0].ok;
        if (canSelect) {
          const count = (await q(`select count(*)::int as n from public.${quoteIdent(table)}`))[0].n;
          if (count !== 0) failures.push(`No-membership identity can read ${count} row(s) from public.${table}.`);
        }

        // For granted write operations, RLS must be active and an operation-
        // appropriate policy must exist. Real invalid-row attacks are covered by
        // the fixture-based DB tests; catalog inspection prevents an accidental
        // grant without a policy from slipping through this deployment gate.
        for (const op of ["INSERT", "UPDATE", "DELETE"]) {
          const granted = (await q("select has_table_privilege(current_user,$1,$2) as ok", [`public.${table}`, op]))[0].ok;
          if (!granted) continue;
          const policyCmd = { INSERT: "a", UPDATE: "w", DELETE: "d" }[op];
          const policies = (await q(`select count(*)::int as n from pg_policy p
            where p.polrelid=$1::regclass and p.polcmd in ($2,'*')`, [`public.${table}`, policyCmd]))[0].n;
          if (policies === 0) failures.push(`${role} has ${op} on public.${table} but no matching RLS policy.`);
        }
      }
    } catch (e) {
      failures.push(`Could not test as "${role}": ${e.message}`);
    } finally {
      await c.query("rollback");
    }
  }

  // Privileged financial functions must never be executable by ordinary users.
  for (const signature of [
    "public.issue_settlement_token(uuid,text,numeric,text,text,text,text)",
    "public.record_unmatched_payment(text,uuid,text,uuid,numeric,text,text,text,text,text)",
    "public.claim_platform_orders_for_reconciliation(integer,integer,interval)",
    "public.record_platform_reconcile_result(text,text,text,text)",
  ]) {
    const exists = (await q("select to_regprocedure($1) is not null as ok", [signature]))[0].ok;
    if (!exists) failures.push(`Required privileged function ${signature} is missing.`);
    else {
      const exposed = (await q("select has_function_privilege($1,$2,'EXECUTE') as ok", [role, signature]))[0].ok;
      if (exposed) failures.push(`${signature} is executable by ${role}.`);
    }
  }
} finally {
  await c.end();
}

if (failures.length) {
  console.error("\nRLS CHECK FAILED\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("RLS check passed: restricted role, tenant visibility, write-policy coverage, and privileged functions verified.");
