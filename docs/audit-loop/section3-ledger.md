# Section 3 — coverage ledger (final)

Status: **CLOSED**. Every surface below is measured; none remains partially or un-
covered. Each entry names the tests that prove it. Sabotage proofs are recorded in the
commit messages, because a test that cannot fail proves nothing.

| Surface | Status | How it was measured |
|---|---|---|
| Login: authentication cannot be bypassed | covered | source+runtime+http |
| Password management | covered | runtime |
| Sessions: expiry, revocation, logout | covered | runtime |
| Role assignment | covered | adversarial DB+RPC |
| Staff onboarding | covered | adversarial DB |
| Parent onboarding | covered | adversarial DB+runtime |
| Invitations | covered | adversarial DB |
| Account lifecycle (suspend/remove/disable) | covered | runtime+DB |
| Multiple memberships | covered | adversarial DB |
| Error handling: no credential or account leakage | covered | runtime HTTP |
| Staff invitation lifecycle (staff invites) | covered | adversarial DB |
| Registration abuse and enumeration at the HTTP layer | covered | runtime HTTP |
| Password change UX (a signed-in user changing their own password) | covered | runtime |
| Second-factor assurance (the right person, not just the right password) | covered | runtime |

## Evidence per surface

### Login: authentication cannot be bypassed
*covered — source+runtime+http*

verification before sign-in (403 until verified, measured); non-enumerating registration; reset token single-use and tamper-proof; ACCOUNT throttle independent of X-Forwarded-For (T1, sabotage-proven); locked account returns a wrong-password body; HTTP probe 12/12 refused while rotating the header; MFA lock after 8 wrong codes (S3-12)

### Password management
*covered — runtime*

policy enforced at the BOUNDARY, not just the forms (sign-up + reset; R3, sabotaged); in-app change requires the current password and revokes OTHER sessions (P1-P3, sabotaged); reset revokes sessions; admin/owner activation path covered

### Sessions: expiry, revocation, logout
*covered — runtime*

past-expiry session resolves to no user and is reaped; sign-out then replaying the cookie yields no user; a young session is not extended while one older than updateAge is renewed (S3-13, sabotaged); suspension and removal kill authorisation at the DB on the next request (C1, C2, S3-04, S3-05)

### Role assignment
*covered — adversarial DB+RPC*

B1-B5 plus a fresh probe of the custom-role path: a holder of members.manage cannot mint a role carrying a permission it lacks ('You cannot grant a permission you do not hold'), cannot promote itself to school_owner, and self-assigning an empty custom role changes nothing

### Staff onboarding
*covered — adversarial DB*

H1-H11 staff-invite journey: the code grants a request only; no self-approval and no peer approval of an own request; headmaster/school_admin cannot be requested; single use per role; approvals not replayable; two simultaneous approvals yield exactly one membership on separate connections

### Parent onboarding
*covered — adversarial DB+runtime*

the invitation is the only path that binds guardians.user_id; a typed email alone is refused (20261203000039); guardian sees only active links (E1, E2); the email-keyed lookup in context/dashboard is bounded by BOTH an active membership and school scope, and self-service email change is DISABLED (CHANGE_EMAIL_DISABLED, measured), so the email key cannot be hijacked

### Invitations
*covered — adversarial DB*

tampered/expired/revoked/consumed invitations cannot grant access; concurrent claim yields one winner on real separate connections; the expiry sweep is scoped to schools the caller can administer (D3b rewritten to be deterministic after a one-off unreproduced failure)

### Account lifecycle (suspend/remove/disable)
*covered — runtime+DB*

live cookie refused after suspension (307 /suspended) and after removal (307 /join) with no school data; DB-level permissions gone immediately; a removed member cannot re-activate itself (C3)

### Multiple memberships
*covered — adversarial DB*

per-school permission resolution; no bleed across memberships; switching schools re-resolves from the database and the hint cookie is only honoured for an active membership

### Error handling: no credential or account leakage
*covered — runtime HTTP*

unknown vs known vs wrong-password sign-in are byte-identical with no cookie set; duplicate registration creates no second account and does not say 'already exists'; a fabricated reset token is refused and not echoed; no hash, digest, secret, recovery code, TOTP URI or SQL error appears in any body or header (S3-14)

### Staff invitation lifecycle (staff invites)
*covered — adversarial DB*

H1-H11, tests/db/section3-staff-invite.test.mjs; sabotaged twice: removing the admin-role guard reddens H3, removing the approval permission check reddens H2

### Registration abuse and enumeration at the HTTP layer
*covered — runtime HTTP*

30 wrong passwords produce the same surface response; the account throttle now exists and is not defeatable by rotating X-Forwarded-For (T1/T2); reset requests are capped per account too (R5, sabotaged); registration and reset requests are indistinguishable known vs unknown (R1, R4)

### Password change UX (a signed-in user changing their own password)
*covered — runtime*

built, not deferred: /account/password -> server action -> changeOwnPassword with the current password and revokeOtherSessions:true, linked from the account menu; P1-P3

### Second-factor assurance (the right person, not just the right password)
*covered — runtime*

S3-12: with the per-IP limiter cleared, a fresh challenge and a fresh source address every attempt, the account locks at 8 wrong codes and stays locked; a locked account refuses even a CORRECT code. Sabotaged: accountLockout.enabled=false -> red. I corrected my own first probe, which reused one challenge and measured the per-challenge budget instead of the account lock.

