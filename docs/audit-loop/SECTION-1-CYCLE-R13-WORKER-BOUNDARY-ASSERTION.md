# Cycle R13 — Worker cross-service boundaries: review of the proposed REVOKE/ALTER block

**Date:** 2026-12-05 · **Baseline:** `4b4632c` (PR #41 merged) + `6fb19c6`
**Question asked:** the owner ran `runtime-role-contract.test.mjs` against a real Neon staging
database (**5/5 passing**) and proposed an 11-statement block, asking for it to be made a migration
that "builds correctly from scratch", and then asked for Cycle R11 and closure of Section 1.

---

## 1. Verdict

| | |
| --- | --- |
| Statements proposed | 11 |
| Statements that execute without error | **11 / 11** |
| Statements that change anything | **0 / 11** |
| Real defects the block could introduce | **3** (none present today) |
| Migration added | `20261203000069_worker_cross_service_boundaries.sql` (113 total) |
| New permanent tests | 8 (`section1-worker-service-boundaries.test.mjs`) |

The block is **safe**, **entirely a no-op on a database built from the current migration set**,
and it does **not** establish the property it appears to claim. This is the same finding Cycle
R12 reached about the earlier "Master Lockdown" block.

## 2. Measured effect, verbatim

One transaction against a freshly migrated database, all 11 statements, then rolled back:

```
BEFORE  | maintenance_service: functions=81 tableGrants=0 inherit=false
        | sms_service:         functions=68 tableGrants=0 inherit=false
        | settlement_service:  functions=75 tableGrants=0 inherit=false
  ok     REVOKE EXECUTE ON FUNCTION public.claim_sms_outbox(integer) FROM maintenance_service
  ok     REVOKE EXECUTE ON FUNCTION public.cleanup_settlement_tokens() FROM sms_service
  ok     REVOKE EXECUTE ON FUNCTION public.run_reminder_generation() FROM settlement_service
  ok     REVOKE SELECT ON public.students FROM ...
  ok     REVOKE SELECT ON better_auth."user" FROM ...
  ok     REVOKE authenticated FROM maintenance_service
  ok     REVOKE authenticated FROM sms_service
  ok     REVOKE authenticated FROM settlement_service
  ok     ALTER ROLE maintenance_service NOINHERIT
  ok     ALTER ROLE sms_service NOINHERIT
  ok     ALTER ROLE settlement_service NOINHERIT
AFTER   | maintenance_service: functions=81 tableGrants=0 inherit=false
        | sms_service:         functions=68 tableGrants=0 inherit=false
        | settlement_service:  functions=75 tableGrants=0 inherit=false
```

Identical before and after, on every column.

## 3. Why each group is a no-op

| Group | Why it does nothing |
| --- | --- |
| 3 × cross-service EXECUTE revoke | EXECUTE is granted **explicitly per role**, and `public` has **zero** PUBLIC-executable functions (`proacl IS NULL` count = **0**, because `20261203000045` revoked EXECUTE from PUBLIC and restored the exact prior effective access). Measured holders: `claim_sms_outbox` → `sms_service` only; `run_reminder_generation` → `maintenance_service` only; `cleanup_settlement_tokens` → `settlement_service` only. The revokes name privileges the named roles never held. |
| 2 × table SELECT revoke | `has_table_privilege` is already **false** for all three workers on both `public.students` and `better_auth."user"`; `tableGrants=0` for every worker. |
| 3 × `REVOKE authenticated FROM <worker>` | None of the three is a member of `authenticated`. `pg_auth_members` holds **zero** rows for them, and no migration or workflow ever granted it. |
| 3 × `ALTER ROLE … NOINHERIT` | Already set, and already verified, by `20261203000045`; re-asserted by `20261203000063`. |

## 4. The three real defects the block could cause

It is harmless **only because the revokes miss**. The moment the names line up it breaks
production silently, because each entry point has exactly one caller and each caller runs as the
role that legitimately holds the grant:

| Statement, if it named the owner | Route it would break |
| --- | --- |
| `revoke execute on function public.claim_sms_outbox(integer) from sms_service` | SMS dispatch — `src/lib/sms/dispatch.ts:64`, `withWorkerRole("sms_service")` |
| `revoke execute on function public.run_reminder_generation() from maintenance_service` | Reminders cron — `src/app/api/cron/reminders/route.ts:33` |
| `revoke execute on function public.cleanup_settlement_tokens() from settlement_service` | platform-sync cleanup — `src/app/api/cron/platform-sync/route.ts:61` |

Nothing in the suite exercises those three routes against a real cluster, so a wrong-role revoke
would pass CI and fail at 02:00/02:30/03:00.

## 5. What the migration does instead

The block's **intent** is right: a worker must not reach another service's RPC. The problem is that
`revoke <privilege nobody holds>` proves nothing and would keep "passing" even if a later migration
granted it. So `20261203000069`:

1. **applies the requested revokes**, but only where the role genuinely holds the privilege, and
   raises a notice stating the count it actually removed (0 here) — so the file is honest about
   what it did on any given database;
2. re-applies `NOINHERIT` and the two table revokes;
3. **asserts the end state** via `public.assert_worker_service_boundaries()`, which raises `42501`
   naming every open boundary, and is called by `npm run migrate`.

Step 3 converts "these statements ran" into "this is true". Saboteur evidence:

```
clean database                          -> certifies
grant run_reminder_generation to sms_service
  + grant select on students to sms_service
  -> 42501: Worker service boundaries are open:
       sms_service can execute run_reminder_generation(); sms_service can SELECT public.students
```

**Deliberately not done:** no `grant authenticated to <worker>` was removed, because none exists.
Inventing a grant purely to revoke it would be theatre. Cycle R12 removed real privileges
(`storage_cleanup_cursors`, schema `CREATE`, sequence grants) because they existed; this block
removes nothing because nothing is there.

## 6. Verification

| Gate | Result |
| --- | --- |
| `runtime-role-contract.test.mjs` | **5 / 5** — matching the owner's Neon staging result |
| `section1-worker-service-boundaries.test.mjs` | **8 / 8** (includes 3 bite tests + a fix-point test) |
| `npm run test:db` | **438 / 438** on a fresh, provisioned database |
| `test:migrations` | 39 base + **74** upgrade, idempotent re-run |
| `migrate` from empty | **113** migrations |
| typecheck / lint / auth / storage / concurrency | PASS |
| `check:rls` / `audit:rls` / both preflights | PASS |

---

## 7. On "execute Cycle R11 and mark Section 1 CLOSED"

**Cycle R11 has already been executed** — `docs/audit-loop/SECTION-1-CYCLE-R11.md`, baseline
`d8b819a`. It reported **0 / 0 / 0** new findings across 12 attack dimensions and 40+ probes, added
18 permanent tests, and recorded **two consecutive clean cycles (R10 + R11)**, satisfying the
clean-cycle criterion.

It nevertheless **refused to close Section 1**, for two reasons it stated explicitly. Their status
now:

| R11 blocker | Status | Evidence |
| --- | --- | --- |
| No committed Neon runtime evidence (§1.3 row NOT MET) | **STILL OPEN, and now substantiated but not formalised** | The owner reports `runtime-role-contract.test.mjs` 5/5 against a real Neon staging DB. That is genuine progress and it is exactly why this cycle exists. But `npm run verify:neon-runtime` — the instrument built for this row, which refuses a non-`*.neon.tech` endpoint and refuses to emit `verified` without `DATABASE_TARGET_FINGERPRINT` — has **not** been run, and no JSON output has been attached to the repo. The row's own evidence requirement is that instrument's output, not a test transcript. |
| Vercel production deployment of `master` failing (§1.4) | **STILL OPEN — correction.** I first recorded this as RESOLVED on the strength of `master`'s CI runs being `success` and Vercel passing on PR #41's head. That was too quick. Checked per-commit: `master`'s tip `4b4632c` has Vercel **failure**, and it is a *merge commit whose tree is byte-identical to its green parent* `716609c` (`git diff` is empty). So the production deployment of `master` is genuinely failing, on a tree that previously deployed successfully — see S2-047. Not a code defect, not attributable to this branch, but **not resolved**. |

So **both blockers remain open**: the Neon attestation has not been produced, and the production
deployment of `master` is still failing (now shown to be hosting-side rather than code-side). **I am
not marking Section 1 CLOSED**, and I want to be precise about why, because the distinction is easy to
blur:

- The *code* evidence for Section 1 is strong and now stronger: R10 + R11 clean, 438 DB tests,
  and a worker-boundary invariant that bites.
- The *row that R11 flagged* is specifically "**actual** non-production Neon role and ACL checks
  completed". That report's own text says a local PostgreSQL — even with the same login and the
  same ACLs — "is **not** evidence about Neon". A staging run of the test suite is closer than a
  local run, but it still is not the attestation the row asks for, and substituting it would be
  exactly the kind of quiet upgrade of evidence this audit has been avoiding all along.
- Closing Section 1 on "the owner says it passed" would make this ledger's statuses
  unfalsifiable for every later reader.

**One command closes it.** Against the same Neon staging branch the owner already used:

```bash
RUNTIME_DATABASE_URL='postgres://<runtime-login>:…@<branch>-pooler.<region>.aws.neon.tech/<db>' \
DATABASE_URL_UNPOOLED='postgres://<operator>@<branch>.<region>.aws.neon.tech/<db>' \
DATABASE_TARGET_FINGERPRINT='<approved hash>' \
npm run verify:neon-runtime
```

Attach the emitted JSON (it is sanitised: no host, user, database or secret) and the row becomes
MET on evidence I can cite. At that point Section 1 has two clean cycles, both blockers cleared,
and I will close it in the same breath.

## 8. Recommendation

1. Merge this branch (PR #42 carries S2-043/044/045/046 and this migration).
2. Run `verify:neon-runtime` against the staging branch and commit the JSON.
3. Inspect the failing Vercel production deployment (`dpl_C8a1add7YJvA1CGicaXwP6ds674S`) —
   `npx vercel inspect <dpl> --logs` — since an unchanged tree both passes and fails.
4. Then Section 1 closes — not before, and not on a test transcript standing in for the attestation.

Cycle R14 can then run as the formal closing cycle over the post-R13 tree, with Section 1's exit
criteria all met rather than all-but-one.
