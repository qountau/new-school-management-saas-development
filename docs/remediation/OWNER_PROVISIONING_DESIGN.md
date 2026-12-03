# Owner provisioning failure model and recovery contract

**Baseline:** `43f50af5a8704c9d8730f86dcdf3180bb40b9f47`  
**Forward migration:** 61 (`20261203000017_platform_owner_provisioning.sql`)

## Boundary

Only an authenticated platform administrator may invoke the provisioning function. The function runs as its database owner and returns only the owner UUID plus non-sensitive workflow state. The internal legacy lookup function has no grant to application, service, anonymous, or Better Auth runtime roles. `better_auth_runtime` retains no direct access to `auth.users`, provisioning records, schools, profiles, memberships, subscriptions, or platform audit data.

## Atomic database state

One PostgreSQL transaction:

1. locks the idempotency request, normalized owner email, and school slug;
2. verifies/reuses a Better Auth identity, or resolves only the UUID of a legacy identity, or generates a new UUID;
3. creates the Better Auth identity without a password and without verification;
4. synchronizes the UUID compatibility identity without copying a legacy password hash;
5. creates the school, settings, campus, roles, owner membership, subscription, and school audit;
6. updates owner contact data;
7. records the immutable request hash and activation state; and
8. records the platform owner-link audit.

Any identity, school, membership, subscription, or audit error rolls the whole transaction back. Repeating the same request UUID and payload returns its durable result; reusing that UUID with different data fails. Different request UUIDs targeting the same owner or slug are serialized and then constrained by canonical unique keys.

## External activation state

Mail is never attempted before the database transaction commits. The action atomically claims `pending` or safely failed work as `sending`, then invokes Better Auth's non-sensitive password-reset delivery. It reports:

- `sent`: transport accepted the request;
- `failed`: configuration/database failure known not to represent accepted provider delivery;
- `ambiguous`: transport/timeout outcome could have been accepted; automatic and operator retries are blocked pending reconciliation;
- `not_needed`: an existing verified credential account was linked unchanged.

A crash before claim leaves `pending`; a crash after claim leaves `sending` for explicit operational reconciliation. `platform_reconcile_owner_activation` requires a platform administrator, a recorded `confirmed_sent` or `confirmed_not_submitted` resolution, and meaningful evidence; it audits the decision before a known-not-submitted outcome becomes retryable. This deliberately does not claim transactional atomicity with SMTP.

## Test evidence required

- new, existing Better Auth, and legacy owner outcomes;
- no hash copying or automatic verification;
- identity rollback on school/audit failure;
- exact replay and conflicting replay;
- real multi-connection duplicate concurrency;
- one activation claim, terminal reporting, and ambiguous retry blocking;
- direct denial of the legacy lookup and provisioning tables to restricted roles;
- fresh-install and historical upgrade migration paths.
