# Section 4 — Data exposure, files and privacy

**Baseline:** `master` @ `543b233` (Sections 1–3 closed) · **Branch:** `arena/d5b46d4e-…`
**Status:** CLOSED after fourteen cycles, the last two clean (`C13-01`, `C14-01`) — the closing
condition. The earlier attempt to close at cycles 9–10 was withdrawn when the owner pointed out
that cycle 6 had produced a Medium, and re-auditing the surfaces the owner named then found two
more Mediums (C11-01, C12-01). Every item below is
either **measured** or explicitly **NOT VERIFIED / NEEDS-OWNER**. Tenant-facing code was not
changed without a measurement that failed first.

**Cycle log:** c1 S4-01…S4-07 · c2 C2-01, C2-02, C2-03 *(refuted)*, C2-04 · c3 C3-01 · c4 clean
· c5 C5-01 · c6 C6-01 · c7 **C7-01 refuted by its own test** · c8 C8-01 · c9 clean · c10 clean
*(closure withdrawn — cycle 6 had produced a Medium)* · c11 C11-01 · c12 C12-01 · **c13 clean** ·
**c14 clean** → CLOSED.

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

## Cycles 1–10

### C2-01 · A teacher could write attendance for a class they do not teach (Medium)

Measured with a real `teacher_assignments` fixture: a teacher assigned only to Form 1 wrote an
`attendance_records` row for a child in Form 2. The insert policy checked school membership,
not the class. Attendance is the register a parent sees and the absence trail the school
relies on. Migration `…98` requires an assignment on the session's class and year.

### C2-02 · `exam_results_select` was not scoped (Medium)

A teacher could read marks for a class and subject they do not teach. `…99`: results are
readable by `results.view` holders for their own classes/subjects, by `results.approve`, and by
the student's guardians.

### C2-03 · REFUTED — "unscoped" queries are bounded by RLS

A DAL query without an explicit student predicate was suspected of exposing other students.
Measured with a parent session: **0** rows of other families; with a teacher: **0** finance
rows. No defect. Recorded here so it is not re-raised; `C10-3`/`C10-4` now pin the property.

### C2-04 · A purge failure aborted the retention run halfway (High)

A dependent row made a parent-table purge fail and the run aborted: earlier deletions applied,
unrecorded. That is partial destruction with no record of what was destroyed. `…101`: per-table
error capture, dependency order, counts and outcome on the run row, idempotent.

### C3-01 · A teacher could enter a mark for a non-taught class (High)

With `exams.status='draft'`, a teacher wrote an `exam_results` row outside their assignments.
`…102` requires a `teacher_assignments` row for that class and subject. Note the property
asserted is the **stored attribution** (a trigger rewrites `entered_by`), not refusal — my
first test asserted the wrong thing.

### C4-01 · CLEAN — download headers

Five assertions over filename construction. No product change. One of my own assertions was
wrong: a sanitised name may legitimately still *contain* the text `; filename=` inside a quoted
value, so the property is escaping, not substring absence. Sabotage (raw filename in the
header) renders `X-Injected: 1` and reddens D1.

### C5-01 · The retention cron purged live data on a GET (Medium)

Measured on a production build: `GET /api/cron/retention?dry_run=false` ran the irreversible
purge (`rows_affected: 5`). Vercel retries cron with GET, so one retry destroyed data twice,
and a prefetcher holding the URL could do it unprompted. Live now requires **POST** *and* the
secret. Re-measured: GET → `dry_run:true`, POST → `dry_run:false`, POST with no query → dry,
missing/wrong secret → 401.

### C6-01 · A guardian saw the file but not the document record (Medium)

Measured: a linked active guardian read **1** row of `uploaded_files` for the child and **0**
of `student_documents` for the same child. The portal silently omitted birth certificates and
transfer letters while the bytes were readable.

**My first fix was wrong in its blast radius.** I reused `may_view_student`, satisfied by
`students.view`, which let the **bursar** read birth certificates — `tests/db/security.test.mjs`
caught it with 5 failures. A relationship authorises a document; a staff member still needs
`documents.view`. `…103` adds `may_read_student_document` = `is_guardian_of OR is_own_student
OR documents.view`, and `C6-5b` pins the bursar case.

### C7-01 · REFUTED by the test I wrote to prove it

I read `getCtx`'s permission query — `role_permissions` joined on `role_id` alone, no
`rp.school_id = m.school_id` — and concluded that a teacher in school A who is a bursar in
school B would hold `finance.view` in A. **I patched it before measuring.** The suite then
refused to fail, and it was right: `role_permissions (school_id, role_id) → roles(school_id, id)`
and the same composite key on `membership_roles` make the row impossible (the insert is
refused), and roles are distinct rows per school.

I reverted the change. The two extra predicates stay only as defence in depth. The lesson is
in `errors` rather than in the product: *a query that looks unsafe is not a finding until it
returns something it should not.* One clean cycle cannot be founded on that mistake, which is
why cycle 7 does not count as one of the two.

### C8-01 · A revoked guardian kept reading guardian-only announcements (Medium)

Measured, one linked child, active then revoked:

| state | what the parent reads |
|---|---|
| link active | `["Everyone", "Guardians only"]` |
| link revoked | `["Everyone", "Guardians only"]` ← still visible |
| `notify_announcement` after revocation | **0 rows** ← fan-out already correct |

The fan-out and `is_guardian_of` both require an **active** link; `is_school_guardian` — used
only by `announcements_select` — asked merely whether a `guardians` row existed. A parent whose
child had left kept reading fee demands, absence notices and safeguarding notes. The system
withheld the notification but not the body, which is exactly the inconsistency that made the
bug visible. `…104` makes the audience helper mean "guardian of at least one active link".

### C9-01 · CLEAN — notifications, tickets, profiles, audit logs

- a parent reads only their own notifications; `kind='message'` additionally requires a real
  `message_outbox` row joined through an **active** link, so a revoked link hides the message
  notice even though the notification row survives;
- a parent cannot mark another parent's notification read (0 rows, still unread);
- tickets stay with the author, the leaders, and the role the category routes to
  (billing→accountant, technical/data→school_admin, training→academic_officer, other→headmaster);
  measured: teacher 0, other parent 0, author 2 of 2;
- profiles are not a directory: a parent reads only itself;
- 400 sampled `audit_logs.metadata` values carried no email, phone or token-shaped field, and
  `audit.view` is the only route to the table.

### C10-01 · CLEAN — student portal, finance scoping, school switch

- the portal sees its own `students` row and its own profile only, and unlinking
  `students.user_id` revokes access immediately;
- a parent sees their own child's invoice, installment schedule and balance and **0** of
  another family's; a teacher without `finance.view` reads **0** rows of all six finance tables;
- the `school_hint` cookie only selects among schools where the membership is active
  (`usable.find(hint) ?? usable[0]`), so it cannot select a school the user does not belong to.


## Cycles 11–14

These were run against the four surfaces the owner named, and the two Mediums found were both
in code that a previous cycle had already touched.

### C11-01 · A checkout capability token answered forever (Medium)

The browser keeps `shuledesk:platform-order:<schoolId>` in localStorage so a pending
mobile-money payment survives a reload, and keeps it for an `expired` order **on purpose** so a
late payment still finds its order. That exception is legitimate. The function under it was not:
`public_platform_order` had no recovery window.

| state | response to an unauthenticated POST /api/payments/platform/poll-status |
|---|---|
| live order | `{"status":"pending","school_id":…,"invoice_number":"PSI-…","amount":"50000.00"}` |
| closed **two hours** earlier | `{"status":"expired","school_id":true,"invoice_number":"PSI-8dbbb712","amount":"50000.00"}` |
| closed arbitrarily long ago | the same, forever |

The token *is* the credential for that endpoint. So a handed-over phone, a shared browser or a
stolen laptop kept the previous user's school UUID, subscription invoice number and exact
amount indefinitely, and the token could still drive provider reconciliation for that school.
Signing out cleared nothing, because nothing in the sign-out path knew about it.

Fixed on both sides: the read is bounded to 24 hours after the order closes — long enough for
one reconciliation cycle to catch the late payment the exception exists for — and the component
drops the stored token once that window has passed (`tokenIsSpent`, derived from its own
`RECOVERY_WINDOW_MS`, so the two numbers cannot drift).

### C12-01 · The R2 cleanup cron ran live on a GET, and logged every run as live (Medium)

**The C5-01 defect, in the route that never received the fix.** `/api/cron/r2-cleanup` kept

```ts
const dryRun = req.nextUrl.searchParams.get("dry_run") === "true";
```

— live by default, for every method. `vercel.json` schedules this job with a **GET**, and
Vercel re-invokes the same URL after a timeout, so the scheduler's default path was an
irreversible storage delete that a retry repeats.

A second defect sat beside it: `startRun`/`finishRun` passed a literal `false` to
`storage_cleanup_runs.dry_run`, so the audit table recorded **every** run as a live sweep,
including dry runs. That is the more uncomfortable part: the table an operator would consult to
answer "did a dry run happen, or a real one?" could not answer it, and it was the table I
myself reached for as evidence — so I could not claim the earlier observation as proof until
the flag was fixed. It is recorded here rather than quietly corrected.

`dryRun = !(wantsLive && isPost)` now matches the retention route, and the audit records the
run's own flag. The behavioural test **executes** the handler for all four request shapes
(GET, GET+`dry_run=false`, POST+`dry_run=false`, POST) because no R2 bucket is reachable from
here — asserting the source alone would prove nothing about what runs.

### C13-01 · CLEAN — retention boundary, teacher scoping, export scoping, auth enumeration

- **No purge or retention function accepts a school argument** (asserted over `pg_proc`, so a
  future signature change fails the suite). It is structurally impossible to aim a purge at
  another tenant, and no purge is executable by `authenticated` at all.
- The student purge takes exactly aged + archived + **unreferenced** rows; a referenced student
  and an active student stay. Sabotage (drop the reference guard) reddens two tests.
- Bodies are replaced with a marker, not nulled; rows inside the window are untouched; audit
  logs are reported and never deleted.
- Teacher scoping holds for the student list, attendance writes, exam marks **and the students
  export** — including after `reports.export` is granted. Exports: teacher 403, parent 403,
  bursar 200 on all four kinds with their own school's rows.
- Password reset and sign-in answer identically for existing and unknown addresses; sign-up
  with an existing email returns a bare 500 with no user data.

### C14-01 · CLEAN — cache headers and the service worker, on a production build

Measured with `curl` against `next start`:

| path | status | Cache-Control |
|---|---|---|
| `/login` | 200 | `private, no-cache, no-store, max-age=0, must-revalidate` |
| `/dashboard`, `/students` | 307 → /login | same |
| `/offline` (the one page the worker precaches) | 200 | same |
| `/sw.js` | 200 | `no-cache, no-store, must-revalidate` + `Service-Worker-Allowed: /` |
| `/api/export/students` | 401 | `no-store` |
| `/api/cron/retention` | 401 | *none* |
| `/api/files/<id>` | 307 | *none* |
| `/api/auth/ok` | 200 | *none* |

**The three without a header are not findings, and the reasoning matters more than the
conclusion:** a missing `Cache-Control` is only an exposure when a *compliant* shared cache
would store the response. RFC 9111 allows heuristic freshness only for 200, 203, 204, 206, 300,
301, 308, 404, 405, 410, 414 and 501 — so a 401 or a 307 will not be stored, and the single 200
is Better Auth's liveness probe returning a constant `{"ok":true}` with no user, school or data.
Adding `no-store` there would be tidier; it is a backlog item, not a defect.

The service worker is answered behaviourally, not by reading its source: its own `fetch`
handler is executed against a stubbed Cache API (C11-12) and shows that page navigations, `/api/`
responses and non-GET requests bypass the cache entirely, while `/_next/static/` and `/icons/`
are still stored — so the PWA shell survives offline and no authenticated byte is ever cached.
No browser binary can be installed in this environment (the Playwright download fails), so a
full logout-in-a-real-browser run is **NOT VERIFIED**; everything above is the server and worker
behaviour it would exercise.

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
6. **I wrote a fix before measuring, and the fix was unnecessary** (C7-01). The query looked
   unsafe; the schema made the leak impossible. The test I wrote to prove the finding is what
   refuted it — which is the argument for writing the failing test first, not the fix.
7. **I fixed the right finding with the wrong predicate** (C6-01). Reusing `may_view_student`
   for documents granted the bursar access to birth certificates because `students.view`
   satisfied it. The security suite caught it; a relationship is not a permission.
8. **My own fixture corrupted an unrelated suite.** A `message_outbox` row left `queued` was
   claimed by `tests/db/sms-dispatch.test.mjs`, because `claim_sms_outbox(n)` is global across
   schools. The suite was right and my fixture was wrong; it is now `sent` with the reason in
   the comment, so the next person does not rediscover it.
9. **I tried to close one cycle early, and the owner was right to refuse.** I had two clean
   cycles (9 and 10) but cycle 6 had produced a Medium, so the streak was zero. Re-auditing the
   surfaces named in the refusal found two more Mediums (C11-01, C12-01) that had survived nine
   cycles — both in code a previous cycle had already "finished". A clean cycle is evidence about
   the surfaces actually probed, not about the section.
10. **A fix applied to one twin was not applied to the other.** The retention cron's GET-purges
   defect was fixed in cycle 5; the R2 cleanup cron had the identical line and kept it for seven
   more cycles. When a defect is a *pattern*, the fix is not done until the siblings are swept —
   which is what cycle 13 now does for every remaining cron.
11. **An audit flag that always said the same thing is worse than no flag.** C12-01's second half
   recorded `dry_run = false` for every run, including dry runs, so the table I reached for as
   evidence could not distinguish them. I had to withdraw the claim until the flag was fixed.
12. **A dropped env var, not a defect.** Three gate runs "failed" because I left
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
- **Backups** — still NOT VERIFIED: no restore exercised against this schema. Retention is now
  implemented (below), so a "we delete it" claim cannot be reconciled with a backup that
  silently keeps it. That reconciliation is a NEEDS-OWNER decision, not a code change.
- **The support staff/peer split is a product decision I inferred.** "Staff" now means a
  member whose system role is not `parent`/`student`. If the school intends class teachers to
  see only tickets about their own pupils, or the bursar only billing tickets, that is a
  finer rule than `is_school_staff()` and should be stated by the owner.
- **Teacher scoping is closed** for attendance, results and mark entry (C2-01, C2-02, C3-01)
  and open only in one respect: a teacher with `students.view` can still *list* every student in
  their school. Intra-school, not cross-tenant. Narrowing the list changes cover-teacher and
  exam workflows, so it is a product decision left to the owner.
- **PDPA 2022** — lawful basis and consent for children's data, DPCom registration, processor
  agreements, cross-border transfer, breach notification. Raised as questions, no legal
  conclusion drawn.

## Retention and purge (S4 retention requirement)

Implemented at the owner's direction: messages/SMS bodies older than **1 year**, soft-deleted
records older than **90 days**, driven by `/api/cron/retention` (POST-only for live, C5-01) and
`src/lib/retention/core.ts`, recorded in `retention_runs`/`retention_policy`.

Three deliberate deviations, all recorded because they are choices rather than limits:

1. **There is no `deleted_at` column** in this schema, so "soft-deleted older than 90 days" is
   implemented for the tables that actually carry a deletion marker; nothing was invented to
   satisfy the sentence.
2. **Message bodies are replaced, not nulled**, so delivery/audit rows keep their shape and a
   purged body reads as a sentinel instead of an empty string that looks like data loss.
3. **Audit logs are reported, never deleted.** A retention job that can erase the audit trail
   removes the evidence of its own behaviour.

Dry-run is the default and the only mode a GET can reach; a live purge cannot be reached from a
browser address bar, a prefetcher or a retried cron URL.

**NOT VERIFIED / NEEDS-OWNER:** whether these windows match Tanzanian PDPA 2022 obligations, and
whether backups are subject to the same purge.

## Gate

Database `sec4d`, 148 migrations: unit **320** · db **707** · auth **36** · storage **26** ·
migrations · populated · `check:rls` · `audit:rls` · typecheck · lint · build — all pass.

**Backlog, found incidentally (not an exposure, no data):** a sign-up with an ALREADY-EXISTING
email returns a bare 500 and leaves a `better_auth."user"` row with no `auth.users` mapping —
an orphan identity. No tenant data, no session, and the refusal reveals nothing (the response is
identical whether or not the address exists in a way an attacker can use). It surfaced because
my own probe created one and `tests/db/better-auth.test.mjs` caught it; the row was removed.
Worth a clean-up path and a 4xx instead of a 500, in a later section.

Section 4 suites added across the loop: object keys 4, upload abuse, cleanup safety, export
audit 4, communications K1–K5, headers, retention 18 + core, download headers D1–D5, retention
route V1–V5, documents C6-1…C6-6, cross-school permissions C7-1…C7-4, announcement audience
C8-1…C8-7, clean-sweep C9-1…C10-4, capability token C11-1…C11-6 + C11-7…C11-13, cleanup cron
C12-1…C12-5+E1, retention boundary C13-1…C13-5, cache and worker C14-1…C14-5.

Details: `SECTION-4-DATA-FLOWS.md`, `section4-findings.json`, `section4-ledger.json`.
