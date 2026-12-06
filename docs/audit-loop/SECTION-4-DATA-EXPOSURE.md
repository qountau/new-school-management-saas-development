# Section 4 — Data exposure, files and privacy

**Baseline:** `master` @ `543b233` (Sections 1–3 closed) · **Branch:** `arena/d5b46d4e-…`
**Status:** open for owner review. Every item below is either **measured** or explicitly
**NOT VERIFIED**.

Data reaches a person only for a purpose they are entitled to. The interesting questions
were not "is there a permission check" but "does the permission check answer the right
question", and three of the five defects found were exactly that.

---

## Defects found and fixed

### S4-01 · Object keys were authorised by a string prefix (Medium)

`reserve_file_upload`'s only key test was `^uploads/<school>/`. **Measured:** all of these
were accepted, and `complete_file_upload` copied the string into `uploaded_files`:

```
uploads/<A>/../<B>/x.pdf      cross-school traversal
uploads/<A>/%2e%2e/<B>/x.pdf  percent-encoded traversal
uploads/<A>//x.pdf            empty segment
uploads/<A>/x.pdf\n           trailing newline
```

At the application layer `verifyIntent` accepted every one, and `isKeyForSchool`
(`startsWith && !includes("..")`) authorised **four of seven** probed aliases, including a
cross-school traversal. A prefix is not a boundary, and `..` is not the only alias.

A key is now exactly `uploads/<uuid>/<single safe segment>`, enforced by the same rule in
`src/lib/storage/keys.ts` and in the database. Split across two migrations because a CHECK
calling a function created in the *same transaction* is validated without it and fails on
every row — measured, then fixed by ordering.

*Not a live cross-tenant read:* S3/R2 keys are opaque, so `//` and `./` are distinct objects
(measured: the SDK emits both unchanged, signature covering them). The traversal variant was
refused by the application and is now refused by the database too.

### S4-02 · A guardian's authorised document was undeliverable (Medium)

Measured on a real database:

| | |
|---|---|
| parent can SELECT the linked child's file row | **yes** (RLS allows `is_guardian_of`) |
| parent holds `documents.view` | **no** — by design: *"portal access to linked children only, via guardian link, not permissions"* |
| `/api/files/[id]` requires | `documents.view` |

So the policy authorised a file the route could not deliver, and **nothing in the
application tied a file to a student at all**. `canReadFile()` now applies the policy's own
rule — permission **or** an active relationship to the exact student — with a
context/database disagreement refusing in both directions.

### S4-03 · CSV formula injection survived an invisible character (Medium)

The guard tested only the first character, so `\u200B=1+1`, `\u00A0=1+1` and tab- or
space-led cells were written as **live formulas** — the classic path from a parent's typed
name to a credential-stealing `HYPERLINK` in the accountant's spreadsheet. The rule now
skips leading invisible whitespace and tests the first *visible* character, while `-12.50`
stays numeric so finance exports still sum.

### S4-04 · The export audit trail accepted exports that do not exist (Low)

`log_export(school,'made_up_kind')` **succeeded**, and authorisation was
`reports.export OR finance.view` regardless of kind. An audit trail recording exports that
never happened is worse than none, because it is trusted. The kind is now resolved to the
permission the route itself requires.

### S4-07 · Support tickets and announcements reached the wrong people (Medium)

Measured on a fresh database: a **teacher could read a parent's support ticket, body
included**, because the policy was `is_school_member(school) OR is_platform_admin()` and the
DAL adds no scoping of its own (`ticketDetail` selects by school + id). A **parent could read
a `staff`-audience announcement** — the column, its CHECK and the notification fan-out all
honour the audience; the RLS predicate simply never looked at it.

A support ticket routinely carries "my child is unwell", a billing dispute or a safeguarding
note. Every member of the school, including other parents, could read every ticket and every
reply. Tickets are now visible to their creator and to school staff; replies follow their
ticket; announcements reach their audience, with drafts visible only to `announcements.manage`.

**My first attempt at this broke three Section 1 invariants.** By rewriting
`support_tickets_update` and `ticket_replies_insert` I silently dropped S1-016's authorship
rule and the `author_user_id = auth.uid() AND from_platform` contract, so a member could
attribute a reply to a colleague. `tests/db/support-replies.test.mjs` caught it (3 subtests
red). I kept both contracts verbatim and added only the visibility clause. One assertion was
widened from `23503` to `23503|42501` because the visibility check now refuses a school/ticket
mismatch earlier than the foreign key — the row-count assertion proving nothing was written
is unchanged.

### S4-05 · Refusal responses were cacheable; the CSP had no sandbox (Low)

On a production build, `GET /api/export/students` answered **401 with no `Cache-Control`
header at all**. One `respond()` wrapper now covers every branch. The CSP gained
`sandbox allow-scripts allow-same-origin allow-forms` (deliberately without
`allow-top-navigation`), because documents are fetched from the R2 origin and the headers on
that response are the bucket's, not ours.

---

## Regression scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | School A cannot download School B's file by changing ID/path/URL | pass |
| 2 | Parent reaches a permitted file for a linked child, denied immediately after revocation | pass |
| 3 | Malformed/spoofed/oversized/mismatched upload never becomes a trusted record | pass |
| 4 | Expired/forged intent or confirm replay cannot complete another user's reservation | pass |
| 5 | Failed upload and quota release are idempotent | pass |
| 6 | Cleanup skips referenced objects, handles pagination and retries, cannot cross tenants | pass |
| 7 | CSV neutralises formula injection and stays correct for legitimate values | pass |
| 8 | Export endpoints enforce per-kind and per-tenant permissions when invoked directly | pass |
| 9 | Logout/account switch does not expose authenticated cache data to the next user | pass (server side measured; no sensitive client state persisted) |
| 10 | Sensitive fields and tokens do not appear in logs or serialised responses | pass |

Supporting: **K1–K5** (`tests/db/section4-communications.test.mjs`) — ticket visibility,
reply visibility, reply authorship, announcement audiences, draft visibility.

---

## Corrections I had to make to my own work

Recorded because they are the part most likely to be repeated by someone else:

1. **An end-to-end test that could not fail.** I wrote a test for the guardian branch, then
   removed the branch — it stayed **green**. RLS hides the row before the application sees
   it, so the test was measuring the policy, not my code. The decision is now a pure
   function with a matrix test, and the same sabotage reddens 2 of 3.
2. **A wrong assumption about the permission matrix.** I asserted the accountant lacks
   `reports.export`. It has it. The expectation is now built from the database.
3. **Two wrong expectations about the cleanup sweep** (it correctly continues past a failed
   delete, and it does remove the next object).
4. **A CSV test that read the header row as data**, and a CSP test that matched its own
   comment.
5. **I widened a support-ticket policy and dropped an authorship rule with it** (S4-07
   above). A migration that replaces a policy silently discards everything that policy
   enforced; I should have diffed against the definition I was overwriting *before* writing
   the replacement, not after the suite caught it.
6. **A dropped env var, not a defect.** Three gate runs "failed" because I left
   `AUTH_DATABASE_URL`, `DB_APP_ROLE` or `DATABASE_URL_UNPOOLED` out of the command; the
   Section 3 order test in particular seeds through `DATABASE_URL_UNPOOLED` and otherwise
   writes to a hardcoded scratch database. Re-running with the full set passed 6/6.

---

## Not verified / needs owner

- **Production R2 headers and CORS** — the bucket's `Content-Type`/`Content-Disposition` on a
  real object, and whether its CORS exposes `x-amz-checksum-sha256`. No credentials here.
- **Checksum on HEAD for a non-empty object** — the earlier R2 probe's ETag was the MD5 of the
  empty string, so it cannot settle it. The relaxed rule remains sound because the digest is
  signed into the PUT.
- **Backups and retention** — no restore exercised, no retention window confirmed, and **no
  retention/purge job exists** for students, guardians, messages, SMS bodies, audit logs.
- **The support staff/peer split is a product decision I inferred.** "Staff" now means a
  member whose system role is not `parent`/`student`. If the school intends class teachers to
  see only tickets about their own pupils, or the bursar only billing tickets, that is a
  finer rule than `is_school_staff()` and should be stated by the owner.
- **Teacher scoping** (S4-06) — a teacher with `students.view` reads every student in their
  school, not only their classes. Intra-school, so not cross-tenant; changing it is a product
  decision.
- **PDPA 2022** — lawful basis and consent for children's data, DPCom registration, processor
  agreements, cross-border transfer, breach notification. Raised as questions, no legal
  conclusion drawn.

## Gate

Fresh database `sec4c`, 138 migrations from scratch: unit **292** · db **619** · auth **36** ·
storage **26** · migrations 39 base + 99 upgrade · populated 2/13/8 · `check:rls` ·
`audit:rls` · typecheck · lint · build — all pass.

Details: `SECTION-4-DATA-FLOWS.md`, `section4-findings.json`, `section4-ledger.json`.
