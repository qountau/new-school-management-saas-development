# Product backlog — accepted gaps (not defects)

Gaps the owner has **decided** to accept, with the decision and its date. They are not being fixed,
are not security findings, and must not be re-reported as bugs. Each entry names the risk being
carried and what a future cycle would need to change.

---

## GAP-1 · An approved expense can only be voided by the school owner

**Decided:** 2026-12-03 (cycle 24 remediation). **Status:** accepted, not built.

**What exists.** `finance.void_approved_expense` is owner-only. The approval path already needs two
signatures (*"a second holder must sign off"*, migration `20261203000084`), but voiding an approved
expense is a single-role action.

**Risk carried.** A school that loses or removes its owner cannot void an approved expense at all:
the money stays committed, and the only recovery is a direct database intervention. The owner
judged this to be a single point of failure a financial system should not have.

**Decision.** The Headmaster should be the fallback holder of `finance.void_approved_expense`.
**Not built in this cycle** — it is a business-logic change to the money path, and the owner chose
to keep momentum on the security audit.

**What a future cycle must do**

1. Extend the policy so the permission is satisfied by the owner **or** the headmaster, keeping the
   existing two-signature discipline for voiding (void is not a silent single-key action either).
2. Keep the "last active owner" protection intact (constraint `A school must always keep at least
   one active owner`) — this gap must not become a reason to remove it.
3. Add a behavioural test alongside `tests/db/platform-settlement.test.mjs`-style money-path tests:
   owner can void, headmaster can void, a teacher cannot, and the audit record names who voided.
4. Re-check the audit trail and notification paths for the new actor.
