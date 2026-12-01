# Fresh start: from an empty database to your first school

You own the platform. Schools never sign themselves up: **you** create each school and its owner account, and the
owner then runs their school. The platform console lives at `/platform`, is visible only to platform administrators,
and is never linked from any school screen.

## 0. Before anything else: rotate every secret that was ever committed
`.env.local` was in git history (commits `d5d63b7` … `580d944`). Removing it from the latest commit does not remove it
from history, and anyone who cloned the public repository still has it. In Neon create a new database password and a
new API key, generate a new `AUTH_SECRET` (`openssl rand -base64 48`), and treat the old values as public.
Making the repository private is good but is not a substitute for rotating.

## 1. Configure the host (Vercel, etc.)
Copy `.env.example` and set at least: `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `AUTH_SECRET`, `APP_URL`, `CRON_SECRET`.
Do **not** set `COOKIE_INSECURE`. Prefer running migrations yourself (step 2) over `LOCAL_DB_BOOTSTRAP=1`.

## 2. Create the schema
```bash
DATABASE_URL="<unpooled url>" npm run migrate        # applies supabase/local + supabase/migrations (19 files)
```

## 3. Create YOUR account (once)
```bash
DATABASE_URL="<unpooled url>" AUTH_SECRET="<same secret as the app>" APP_URL="https://app.yourdomain.com" \
  npm run bootstrap:owner -- you@example.com "Your Full Name"
```
It prints a one-time link (24 hours). Open it, choose a password, sign in and go to `/platform`.
There is no web endpoint that can make someone a platform administrator.

## 4. Create the first school
Platform → **New school**: owner name and email, school name, type, plan. The page then shows a one-time link
(valid 72 hours) with **Copy** and **Send on WhatsApp**. The owner opens it, chooses a password, signs in and sees
only their own school. Lost link? School page → **Owners & access** → *Create setup link*.

No email or SMS provider is configured yet, which is why the link is shared by you (WhatsApp works well).

## 5. Billing the school for ShuleDesk
New schools start on the **Trial** plan (30 days by default). When they pay: School page → **Subscription** →
*Change plan*, then *Record plan payment* with the M-Pesa / bank reference. The reference rules are the same strict
ones the schools' bursars follow, each reference can be used once, and everything is in the audit log.
Owners see a banner as the trial ends or a renewal is overdue; nothing is cut off automatically.

## 6. Schedule automatic invoicing
`vercel.json` already runs `/api/cron/invoices` daily at 03:00 UTC (06:00 EAT). Set `CRON_SECRET` on the host.
On another host call `GET /api/cron/invoices` with `Authorization: Bearer $CRON_SECRET`.

## 7. What a school owner does first
Settings → academic year and terms → classes → **Finance → Fee structures** (one per class) → add students.
From then on every enrolled student is invoiced automatically from their class fee structure.
