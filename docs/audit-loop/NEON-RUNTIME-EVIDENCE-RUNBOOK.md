# Closing the Neon runtime-evidence row (§1.3 / §2.7)

This is the one step standing between Section 1 and **CLOSED**. It is an operator task:
it needs credentials that must not pass through an agent, and it produces an artifact to
attach to the audit record.

Everything below has been executed against this repository's own lab database, with the
lab switch on, so the command forms and exit codes are observed rather than described.

---

## What the row asks for, precisely

> Actual non-production Neon role and ACL checks completed.

The specific question is: **does the real hosted database give the deployed app login only
the privileges the local contract expects?**

That is not a question a test suite can answer, which is why a green
`runtime-role-contract.test.mjs` run does not close it. Six of the checks are properties of
the *hosting layer* that only exist on a real Neon branch:

1. Neon assigns role ownership itself; a local cluster's `postgres` owns everything.
2. Neon's default-privilege behaviour (`public` schema grants) differs from a stock server.
3. Per-branch connection pooling is a Neon feature; `-pooler` endpoints do not exist locally.
4. The runtime login must hold **0** implicit table grants — a claim about Neon's grants.
5. `pg_roles` must show the login as the *session* user with no inherited role.
6. Extension availability and `better_auth` schema placement are branch-level facts.

The verifier checks all six plus RLS coverage and function ACLs, in **one read-only
transaction**, and emits sanitised JSON.

---

## Prerequisites

| Requirement | Why |
| --- | --- |
| A **non-production** Neon branch | Never run this against production. It is read-only, but the point is to certify a staging configuration. |
| The schema applied to that branch | `npm run migrate` (or CI) must have run, so `schema_migrations` exists and **matches `db/migrations` exactly**. Do not use a row count as the test — see Step 1. |
| The runtime login **created** | `npm run db:provision-runtime`. A fresh branch has the schema but *no* runtime login; without this you will get `role_switching_at_connect` or a connection error that looks like a code bug. |
| Operator credentials | A connection as the branch's owner, for the ledger count and provisioning. Needs `CREATEROLE` for the provision step. |

Neon connection strings: in the Neon console, **Connect** on the branch. Use the
**direct** (non-pooled) host for the operator connection — migration tooling refuses pooled
URLs — and the **pooled** host for the runtime login, which is what production uses.

---

## Step 1 — apply the schema (skip if CI already did)

```bash
DATABASE_URL_UNPOOLED='postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/<db>' \
  npm run migrate
```

**Do not compare the total to a number written in this document.** That is exactly how a branch
came to be certified while **53 migrations behind `master`**: this step used to say "expect 114",
and 114 was true only for the tree of the day.

The runner prints how many it applied. To check the branch against *this* tree:

```bash
# The ledger must name every migration the tree ships, and nothing else.
DATABASE_URL_UNPOOLED='postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/<db>' \
  node -e '
    import("./scripts/lib/migration-ledger.mjs").then(async ({compareLedger, describeDrift}) => {
      const {default: pg} = await import("pg");
      const c = new pg.Client({connectionString: process.env.DATABASE_URL_UNPOOLED});
      await c.connect();
      const names = (await c.query("select name from public.schema_migrations")).rows.map(r => r.name);
      await c.end();
      const d = compareLedger(names);
      console.log(describeDrift(d));
      if (!d.complete) { console.error("LEDGER DRIFT — apply the missing migrations before verifying"); process.exit(1); }
      console.log("ledger complete:", d.applied, "migrations");
    });'
```

`npm run verify:neon-runtime` performs the same comparison and **fails closed** with
`migration_ledger_drift` plus one `migration_missing` finding per file, so a branch that is behind
cannot produce a `verified` verdict.

## Step 2 — create the runtime login

```bash
DATABASE_URL_UNPOOLED='postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/<db>' \
RUNTIME_DATABASE_URL='postgres://<runtime-login>:<pw>@<branch>-pooler.<region>.aws.neon.tech/<db>' \
  npm run db:provision-runtime
```

Expect `OK: <login> satisfies the runtime role contract.` This is idempotent.

## Step 3 — derive the target fingerprint

`DATABASE_TARGET_FINGERPRINT` is **required**: without it the verifier refuses to emit
`verified`, because the identity of the branch would not be provable. It is a SHA-256 of
`endpoint + port + database` — a one-way digest, containing no secret.

```bash
npx tsx scripts/print-db-fingerprint.mts 'postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/<db>'
```

Observed, on a sample branch, that the pooled and direct hostnames give the **same** hash
(`-pooler` is normalised away), so either connection string may be used as the input:

```
d70cb41d0b2e9bda147d009d03ada6b8ccea5053e514ecb10db11204cfb1ffcd
```

## Step 4 — run the verifier

```bash
RUNTIME_DATABASE_URL='postgres://<runtime-login>:<pw>@<branch>-pooler.<region>.aws.neon.tech/<db>' \
DATABASE_URL_UNPOOLED='postgres://<owner>:<pw>@<branch>.<region>.aws.neon.tech/<db>' \
DATABASE_TARGET_FINGERPRINT='<hash from step 3>' \
  npm run verify:neon-runtime | tee neon-runtime-evidence.json
```

`tee` matters: the JSON goes to stdout, but npm prints its banner to the same stream. **The
artifact is the JSON object**, not the whole file — trim everything above the first `{` before
attaching it.

## Step 5 — attach

Commit `neon-runtime-evidence.json` (the JSON only) and say so, or paste it. Then the row
moves to MET and Cycle R14 becomes the formal closing cycle.

---

## Reading the output

```jsonc
{
  "status": "verified",            // <- the only value that closes the row
  "findings": [],                  // <- must be empty
  "hostedNeonEndpoint": true,
  "pooledEndpoint": true,
  "targetFingerprintVerified": true,
  "role": {
    "canLogin": true,
    "noinherit": true,             // all three must be true/false as shown
    "superuser": false,
    "bypassRls": false,
    "memberships": ["authenticated", "maintenance_service", "settlement_service", "sms_service"]
  },
  "implicitTableGrants": 0,        // must be 0
  "rlsTables": null,               // read from the branch — do NOT copy a number from here
  "rlsEnabled": null,              // must equal rlsTables
  "tenantTablesOwnedByLogin": 0,   // must be 0
  "privilegedFunctionsWithAppExecute": [],
  "migrationsApplied": null,       // both read from the branch and compared to db/migrations
  "migrationsExpected": null,      // must equal migrationsApplied on a complete branch
  // any gap appears as {code:"migration_ledger_drift"} plus one {code:"migration_missing"} per file
  "statementSafety": "single read-only transaction; no rows read from business tables, nothing written"
}
```

The shape above is real output from this repository's lab database (with the lab switch on,
which prints `lab_only_not_neon` instead of `verified`). On Neon the same keys appear with
`"status": "verified"` and no findings.

## Exit codes — observed, not assumed

| Exit | `status` | Meaning |
| --- | --- | --- |
| **0** | `verified` | The row can close. |
| **1** | `violation` | The database *is* Neon and the contract is broken. The `findings` list names each breach. |
| **2** | `unverified` | Could not verify — closed by default. Includes a missing URL, a non-Neon host, or a missing fingerprint. |
| **2** | `lab_only_not_neon` | The lab switch was used. **Never** evidence. |

Failure modes actually reproduced on the lab:

```
"status": "unverified"
"code":   "not_a_hosted_neon_endpoint"
"detail": "Refusing to label a local/disposable server as Neon evidence."

"status": "lab_only_not_neon"
"code":   "not_a_hosted_neon_endpoint"
"detail": "lab run: this is NOT Neon evidence"
```

## Common findings and what they mean

| Finding | Cause | Fix |
| --- | --- | --- |
| `target_fingerprint_not_configured` | Step 3 skipped | Set `DATABASE_TARGET_FINGERPRINT`. |
| `target_expected_mismatch` | Fingerprint from a different branch | Re-derive it from this branch's connection string. |
| `role_switching_at_connect` | The URL logs in as an inherited role, or `RUNTIME_DATABASE_URL` points at the owner | Point it at the runtime login. |
| `membership_missing` / `membership_set_role_disabled` | Step 2 not run, or run as a non-owner | Re-run `db:provision-runtime` as the branch owner. |
| `direct_table_grants_present` | Neon granted `public` defaults to the login | Revoke; this is exactly the hosting-layer difference the row exists to catch. |
| `migration_ledger_readable_by_runtime_login` | The runtime login can read `schema_migrations` | Revoke. The ledger is operator-only. |
| `migration_ledger_incomplete` | Step 1 not run on this branch | `npm run migrate`. |
| `elevated_privilege_*` | The login is superuser/bypassrls | Use the provisioned runtime login, not the owner. |

---

## Two things that are *not* the evidence

- **A passing `runtime-role-contract.test.mjs`** proves the *local* contract holds on
  whatever database it ran against. It cannot observe Neon's ownership, defaults or pooling.
- **A migration** cannot close the row either. Privileges are the subject being measured;
  writing them is not measuring them.

Both are worth having — the worker-boundary work came out of that staging run. Neither is
the attestation.
