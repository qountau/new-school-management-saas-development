# Section 3 — Authentication, sessions and onboarding

**Status: CLOSED.** Merged to `master` in PRs #60, #61, #62, #63 (master = `0989fe3`).

Required outcome: *"Correct identity, access and account lifecycle management … the right
person enters the right school account, receives the right permissions and cannot retain
access after their authorization has ended."*

Correctness is enforced by the **server and the database**. No claim below rests on a UI
check, and every control has a test that was shown to fail when the control was removed.

---

## The three blockers I was given

### 1. S3-05 — sign-in throttle that depends on a header we cannot verify

Better Auth keys its limiter on `ip|path` only; `customRules` cannot change the key. So the
lock was only as real as `X-Forwarded-For`.

**Before:** 30/30 wrong passwords accepted while rotating the header, 0 × 429.
**After, at HTTP level against the production build:** 12/12 refused while rotating the
header, and the correct password is refused too while the account is locked.

The counter storage already existed and **nothing called it** (`auth_login_attempts` plus
`auth_login_{is_blocked,record_failure,clear}`, `maintenance_service` only). It is wired up
through `throttledSignIn()` in `src/lib/login-throttle.ts` — in the library, not the route,
so a direct `auth.handler()` call cannot step around it. That bypass was how I found it.

Key = `HMAC(secret, email)`: not an enumeration oracle, and no address at rest.

### 2. Staff-invite journey — written and run

`tests/db/section3-staff-invite.test.mjs`, 11 tests. The code grants a **request** and
nothing else; a requester cannot approve themselves nor have a peer approve for them;
`headmaster`/`school_admin` cannot be requested at all; the code is single-use per role;
approvals and requests cannot be replayed; only `settings.manage` can read a code; two
simultaneous approvals produce exactly one membership on real separate connections.

Sabotage: removing the admin-role guard reddens H3; removing the approval permission check
reddens H2.

### 3. In-app password change — built, not deferred

`/account/password` → server action → `changeOwnPassword()`. It requires the **current**
password, so a stolen cookie is not enough, and it passes `revokeOtherSessions: true`,
which Better Auth **defaults to false**. Linked from the account menu for every account.

---

## Defects the loop found beyond the brief

| | What was wrong | Measured |
|---|---|---|
| **S3-10** | The password policy was enforced only in our forms. Better Auth enforces length alone, so a direct POST to `/sign-up/email` or `/reset-password` accepted `alllettersonly`. | R3 red before, green after; sabotaging the gate reddens R3 |
| **S3-11** | Reset requests were limited per source address only: 10/10 accepted while rotating it, every one minting a token and sending mail. | R5 red before; capped per account now |
| **S3-12** | The second factor, the strongest control in "the right person enters", had **no test at all**. | Holds: 8 wrong codes → 429 for 15 min, held across rotated addresses and fresh challenges; a locked account refuses even a correct code |
| **S3-13** | Expiry, renewal and logout were configuration, not measured behaviour. | Past-expiry refused and reaped; replayed cookie after sign-out yields nothing; young sessions are not extended, old ones are renewed |
| **S3-14** | HTTP error bodies/headers were untested. | Known vs unknown vs wrong-password are byte-identical with no cookie; duplicate registration creates nothing and says nothing; no hash, secret, recovery code or SQL error anywhere |

---

## A correction I have to disclose

My first MFA probe **reused one challenge** and hit `400` on the sixth attempt. I nearly read
that as "the account lock works". It had measured the per-challenge budget and nothing about
the account. The permanent test mints a fresh challenge per attempt — the actual attack shape.

Two harness defects of mine also fixed rather than papered over: "concurrent" claims that
shared one connection (interleaving `BEGIN`/`COMMIT`, proving nothing), and a teardown that
killed only the parent of `next start`, leaving the suite hanging after it passed.

I also found one **unreproduced** full-suite failure (S3-D3, the invitation expiry sweep). I
could not reproduce it in nine further runs, so I did not claim a fix I could not explain;
instead I rewrote D3b to use its own deterministic fixture rather than scanning whatever
happened to be pending.

---

## The ten mandated scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | School admin reaches another school's account | pass |
| 2 | Teacher mutates a request for admin privileges | pass |
| 3 | Suspended teacher reuses an existing session | pass (`307 /suspended`, no school data) |
| 4 | Removed staff member uses an old session | pass (`307 /join`, no school data) |
| 5 | Invitation reused after acceptance | pass |
| 6 | Two people claim one invitation at once | pass (one winner, separate connections) |
| 7 | Guardian reaches a student without an active relationship | pass |
| 8 | Password changed while another session is live | pass (other sessions revoked) |
| 9 | User in two schools switches between them | pass (re-resolved from the DB) |
| 10 | Recovery/registration repeated or manipulated | pass (R1–R5) |

## Verification

Fresh database, 134 migrations: unit **281**, db **600**, auth **36**, storage **12**,
migration + populated upgrade verification, `check:rls`, `audit:rls`, typecheck, lint, build.
