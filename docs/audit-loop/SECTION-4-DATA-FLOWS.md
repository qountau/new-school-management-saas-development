# Section 4 — data flows and privacy notes

**Baseline:** `master` @ `543b233` (Section 3 closed) · **Branch:** `arena/d5b46d4e-…`

What this document is: the map the exit conditions ask for, with each claim marked
**MEASURED** (a test or probe produced it) or **NOT VERIFIED** (no safe way to check it
from here). It is not a legal opinion and does not substitute for one.

---

## 1. Student and guardian data

| Where it lives | Who can read it | How that was verified |
|---|---|---|
| `public.students` | staff with `students.view`; the guardian of that exact student (`is_guardian_of`); the student (`is_own_student`) | MEASURED — RLS `students_select`; guardian path exercised in the storage suite |
| `public.guardians`, `student_guardians` | staff with `guardians.manage`; the guardian's own row | MEASURED (Section 3) |
| `public.profiles` | the account itself; school staff for their school | MEASURED (Section 3) |
| `uploaded_files` + the R2 object | `documents.view`, **or** an active relationship to the student on the file | MEASURED — `tests/storage/*`, `tests/db/section4-object-keys.test.mjs` |

**Data minimisation on the parent portal** (MEASURED): the public payment page exposes the
student's first name plus the *initial* of the last name, the school name, invoice and
receipt numbers and the amount. It does **not** expose the buyer's phone or email even though
the underlying row (`gateway_orders.buyer_phone/email`) holds them, and the status-poll
endpoint returns only `{status, payment_url}`.

**Known scoping decision, not a defect** (MEASURED): a teacher holding `students.view` can
read **every** student in their school, not only students in classes they teach. Confirmed on
a real database: a teacher with one class assignment read an unrelated child placed in no
class. The role description ("Records attendance and marks for assigned classes") implies
narrower access than the policy grants. This is intra-school, so it is not cross-tenant
exposure; it is listed as **NEEDS-OWNER** because narrowing it changes a workflow (cover
teachers, exams officers) and is a product decision, not a bug fix.

## 2. Finance data

| Where it lives | Who can read it | Verified |
|---|---|---|
| `invoices`, `payments`, `receipts`, `invoice_balances` | `finance.view`, and the guardian of the billed student through the parent dashboard | MEASURED — Section 3 suite; the parent dashboard joins `student_guardians … g.email = ctx.email AND sg.active` |
| CSV exports (`/api/export/[kind]`) | `reports.export` **and** the permission for that kind | MEASURED — `tests/db/section4-export-audit.test.mjs`, `tests/unit/section4-csv-injection.test.mjs` |
| Audit trail (`audit_logs`) | `audit.view` | MEASURED — audit triggers record changed **column names only**, never values |

Amounts travel as strings; a CSV cell that is a real number stays numeric so a finance
export still sums, while anything formula-leading is neutralised (including after invisible
leading characters, which was a real gap — see `S4-03`).

## 3. Documents and object storage

```
browser ──prepareUpload──▶ server: permission + size/type/hash + quota
                              └─▶ upload_reservations row (binds user, school, student,
                                  key, size, mime, sha256, expiry)
        ◀──signed PUT (type+length+SHA-256 in the signature, 300 s)

browser ──PUT bytes──────▶ R2 (private bucket, opaque keys)

browser ──confirmUpload─▶ server: verify MAC, re-check owner+school+key structure,
                          HEAD the object, compare size/type/digest (digest absent on R2 is
                          accepted AND logged), then complete_file_upload

browser ──GET /api/files/:id─▶ server: permission OR active relationship
                                ──302 no-store, no-referrer──▶ 60 s signed GET from R2
```

MEASURED: every hop above has a test, including each key-alias family (`S4-01`), the
reservation replay and release idempotency, and the cleanup worker's refusal to delete a
referenced or a young object.

## 4. Logs

MEASURED by reading every `console.*` call site: logs carry a **category**, a stage, an
error code or an identifier — never a name, phone number, email, token, amount or SQL text.
The one place that used to be silent (a missing checksum on HEAD) now logs a fixed
`{provider, reason}` pair with no key, digest, school or file id.

## 5. Browser, cache and offline

| Claim | Status |
|---|---|
| Authenticated pages are not cached | MEASURED — `Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate` on a production build |
| Data responses are not cached | MEASURED — fixed: the export route's 401/403/404/500 used to carry **no** `Cache-Control`; one wrapper now covers every branch |
| Signed download URLs do not leak via Referer | MEASURED — `Referrer-Policy: no-referrer` on the redirect |
| The service worker never caches HTML, API data, exports or receipts | MEASURED — `tests/unit/section4-security-headers.test.mjs` asserts the fetch handler's shape: non-GET returns, `/api/` returns, navigations go to the network, only `/_next/static/` and `/icons/` are stored |
| Logout clears per-user state | Server side MEASURED (session row removed, cookie refused). Browser side: the only persisted client keys are `sidebar` (UI) and `shuledesk:platform-order:<schoolId>` (a public capability token for a payment page, cleared on terminal status). No student or finance data is persisted client-side. |
| Documents fetched from R2 cannot script our origin | MEASURED as a control — the CSP now carries `sandbox`; the bucket's own `Content-Type`/`Content-Disposition` are **NOT VERIFIED** (no credentials) |

## 6. Retention, deletion, backups

- **Deletion of a document** is a two-phase, retried, idempotent workflow (MEASURED): request
  → `pending` → storage delete → `finish_file_deletion`, with `failed` + attempts visible to
  the cleanup worker. The row is kept with `deletion_status='deleted'`, so the audit trail
  survives the bytes.
- **Retention periods are not implemented and not documented** — there is no purge job for
  students, guardians, messages, SMS bodies, audit logs or sessions beyond Better Auth's own
  session expiry. **NEEDS-OWNER.**
- **Backups** are a provider setting (Neon) and are **NOT VERIFIED** from here: no backup
  restore has been exercised, and no retention window has been confirmed.
- **Cross-border processing**: Vercel, Neon, Cloudflare R2 and the SMS/email providers all
  place Tanzanian personal data outside Tanzania.

## 7. Needs owner / legal review — not certified here

Raised as questions, with no legal conclusion drawn:

1. **Personal Data Protection Act 2022** — lawful basis and consent for **children's** data,
   registration with the Personal Data Protection Commission, data-processing agreements with
   Vercel/Neon/Cloudflare/AzamPay/Beem, cross-border transfer basis, and breach-notification
   duties.
2. **Retention schedule** — how long student records, guardian contacts, financial records,
   SMS bodies and audit logs are kept, and what "deletion" means for each (see §6).
3. **Data-subject requests** — export and erasure are currently manual; there is no tool.
4. **Privacy notice and consent at sign-up** — the checkbox exists; the notice text does not.
5. **Teacher scoping to assigned classes** (§1) — a product decision with privacy weight.
6. **Fiscal receipts** — the current receipt is internal, not a TRA/EFD fiscal receipt.

## 8. Not verified from this environment

- The production R2 bucket's `Content-Type` and `Content-Disposition` on a real object, and
  whether its CORS policy exposes `x-amz-checksum-sha256` to the browser.
- Whether R2 returns `ChecksumSHA256` on `HeadObject` for a **non-empty** object. The earlier
  probe's ETag was the MD5 of the empty string, so it cannot settle the question. The relaxed
  rule remains sound because the digest is signed into the PUT, but the read-back confirmation
  is absent for R2.
- Production backup/restore, and Neon's retention window.
- Any CDN cache behaviour in front of the deployment.
