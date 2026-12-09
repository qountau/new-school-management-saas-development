# Onboarding checklist: a new school on ShuleDesk

This is the **school-level** setup list — what the school's own people do, in what order, and
what breaks if a step is skipped. For infrastructure (Neon, Better Auth, R2, Vercel, email)
see [`FRESH-START.md`](../FRESH-START.md) and this directory's `vercel-runtime.md`,
`MIGRATIONS.md`, `BACKUP-AND-RESTORE.md`. Do not use this document to provision a tenant.

Written against the code at V1 close (`master` @ `0fa953d`). Every step names the screen it
happens on; the labels are the ones the product actually shows.

**The dependency chain is not a preference.** Each step below assumes the one before it exists,
because the screens genuinely refuse or render empty without it:

```
academic year  →  terms  →  classes  →  subjects/teachers  →  fee structure  →  invoices
      ↘                                                    ↗
        pupils (enrolment needs a current year and a class)
```

---

## Before the school can be used

These are done by ShuleDesk, not the school. Confirm them rather than repeat them.

- [ ] The school exists, with **Main Campus** and the default role set created for it.
- [ ] The **owner** has accepted activation by email and can sign in.
- [ ] The **plan** is correct. A `trial` plan has an expiry; `suspended` or `closed` blocks
      staff sign-in, and the school lands on `/suspended` rather than an error.
- [ ] Email delivery works. Invitation and recovery links are **only** sent by email and are
      never displayed to an administrator, so a broken SMTP means a stranded user, not a
      visible one.

---

## Step 1 — Settings, before anything else

**Screen:** `Settings` (`/settings`) as the owner.

- [ ] School name, address, region, phone and email — these print **on every report card**.
- [ ] Currency, date format and language. The currency is used on every money screen; changing
      it later does not rewrite existing invoices.
- [ ] Timezone. Attendance, "today" figures and payment dates are computed in the school's own
      timezone; a wrong setting makes a payment look backdated or future-dated.
- [ ] Copy the **School Invite Code** (shown on this page). You will need it in Step 5.

> The invite code is a staff-join capability, not a secret to publish. Rotating it makes the old
> code stop working immediately — anyone who has not yet requested access needs the new one.

---

## Step 2 — Academic year and terms

**Screen:** `Academic structure` → **Years** tab (`/academics?tab=years`).

- [ ] Create the academic year. **Exactly one must be marked current.**
- [ ] Add the terms inside it, and mark the **current term**.

Why this order: almost every screen keys off "the current year". Without one, the student
list cannot place a pupil in a class (`Set a current academic year to enrol students`), and the
finance overview has no year to report on. Without a current **term**, a teacher cannot write a
report-card remark — the page explains this instead of offering a form that would fail.

- [ ] Set the grading scale — `Settings` → `Academics` → **Grading scale**
      (`/settings/academics/grading`).

> **This is the step most easily missed, and it fails quietly.** If no scale is set, the report
> card still prints, but it leaves the **Grade** column out entirely rather than showing an empty
> heading. A school that prints cards before setting a scale gets a card with marks, positions and
> a remark — and no letter grades. Bands are closed intervals (`80–100` includes 100) and may not
> overlap; a mark that falls outside every band prints an em dash, which is a real gap in the
> scale rather than a bug.

---

## Step 3 — Classes, streams, subjects

**Screen:** `Academic structure` → **Classes**, then **Subjects** (`/academics?tab=classes`,
`?tab=subjects`).

- [ ] Create each class (the school's own names: "Form 1", "Std 4").
- [ ] Optional: streams within a class, with capacities. Capacity is enforced as pupils are
      admitted.
- [ ] Create subjects and attach them to classes.

---

## Step 4 — Staff

Two different mechanisms, and they are not interchangeable:

**4a. Someone who already has a ShuleDesk account** — `Settings` → **Members**
(`/settings/members`), "Add member".

- [ ] Add them and assign a role.
- [ ] Note the product's rule: *"You can only assign roles whose permissions you hold
      yourself."* The owner must do this first pass.

**4b. Someone who needs to request access** — the invite-code flow:

1. [ ] Share the School Invite Code (Step 1).
2. [ ] They sign up and enter the code at `/join`, choosing their role.
3. [ ] The owner approves the request in `Settings` → **Staff requests**
       (`/settings/staff-requests`).

Nobody signs in with school access until the request is approved.

**Then assign teaching:**

- [ ] `Academic structure` → **Teachers** tab: give each teacher their classes/subjects for the
      current year.

> **A teacher sees only the pupils of the classes they are assigned to.** A teacher with no
> assignment sees no pupils at all — this looks like a permissions bug and is not one. Assign
> before the first staff training session.

- [ ] Assign the **bursar** (the `accountant` role) and any other finance staff.

> **A bursar sees only pupils with a financial record** — an invoice, a payment, a fee line or a
> scholarship. A pupil with nothing on the ledger returns "not found" to them, by design. A bursar
> who is *also* a teacher is scoped by their classes instead. This surprises people who expect
> the bursar to see the whole register, so say it out loud during onboarding.

---

## Step 5 — Pupils and guardians

**Screen:** `Students` → **Add student** (`/students`).

- [ ] Register pupils. Class placement requires the current academic year; create classes first.
- [ ] Record the **primary guardian** with an email if that guardian will use the parent portal.
      The form warns that the guardian is "the main contact for fees and school communication".

> A guardian sees only their own children. If a guardian reports seeing nothing, check that the
> guardianship is **active** and linked to the right pupil — not the guardian's account.

---

## Step 6 — Fee structures, then invoices

**Screen:** `Finance` → **Fee structures** (`/finance/fees`).

- [ ] Create **fee categories** (Tuition, Transport, …).
- [ ] Create a **fee structure** — per class, or leave the class empty to apply to every class.
- [ ] Add **fee items** with amounts. An item can apply every term, or be limited to one term.
- [ ] **Generate invoices** from the structure.
- [ ] Check the first invoices on `Finance` → **Invoices** (`/finance/invoices`) and
      **Balances** (`/finance/balances`).

> **Order matters.** A fee item added *after* invoices were generated does not appear on them;
> generate again for the difference. Issued fee schedules are immutable through the normal
> action, which is deliberate — a price change is a new item, not an edit to a bill already sent.

**Recording payments** — `Finance` → **Payments** → record:

- [ ] Cash, bank transfer, mobile money or cheque. Non-cash methods require a reference.
- [ ] A payment can be allocated across several invoices. A receipt is issued.
- [ ] Reversing a payment requires a reason and is a separate, permission-controlled action —
      the original payment and its reversal both stay visible.

> **Unmatched payments.** Money that arrives without a matched invoice is parked in
> **Unmatched payments** (`/finance/unmatched-payments`) for a human to resolve. Nothing is
> silently written off; an untouched item stays visible with its age.

---

## Step 7 — The rest of the school day

Enable only what the school will actually use, so staff are trained on a small surface first.

- [ ] **Attendance** — sessions are per class and date, and a teacher can only open a register for
      a class they are assigned to.
- [ ] **Exams and results** — create the exam, enter marks per subject, publish when ready.
      Marks entered by the wrong teacher are refusable by design.
- [ ] **Report cards** — available once results are published and a scale exists (Step 2).
- [ ] **Timetable**, **Announcements**, **Messages** — messages reach guardians linked to pupils.
- [ ] **Documents** — requires storage to be configured; documents are private to authorised staff.
- [ ] **Expenses** — a bursar records a request; **someone else approves it**. The same person
      cannot do both, which is a control, not an inconvenience.

---

## Step 8 — Before you call it live

- [ ] Add one real pupil end to end, then delete nothing — use them to walk the journey.
- [ ] Confirm each role sees the right thing, not just "a" thing:

| role | should see |
| --- | --- |
| Owner / headmaster / school admin | every pupil, every screen |
| Teacher | only pupils in their assigned classes |
| Bursar (accountant) | only pupils with a financial record; the whole finance section |
| Guardian | only their own children |
| Pupil (portal) | only themselves |

- [ ] Generate one invoice, record one payment, print one receipt, print one report card.
- [ ] Export a CSV and confirm the row count matches the screen it came from.
- [ ] Confirm a second owner or headmaster exists — a single account is a single point of failure
      for approvals, because the person who records an expense cannot also approve it.

---

## Known sharp edges (so they are not reported as outages)

| symptom | cause, not a bug |
| --- | --- |
| Report card prints with no Grade column | no grading scale set — Step 2 |
| Teacher sees no pupils | no class/subject assignment for the current year — Step 4 |
| Bursar gets "not found" on a pupil | that pupil has no financial record yet — Step 4 |
| "Set a current academic year…" on the student list | no year marked current — Step 2 |
| Invoice misses a fee item | the item was added after generation — regenerate |
| Guardian sees nothing | guardianship inactive or linked to a different pupil — Step 5 |
| Staff member signed up but sees nothing | join request not yet approved — Step 4b |
