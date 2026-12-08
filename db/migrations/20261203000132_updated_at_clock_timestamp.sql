-- Section 6, finding S6-10 — the version column was not a version inside a transaction.
--
-- `set_updated_at()` assigned `now()`, which is the TRANSACTION timestamp in PostgreSQL: every row
-- touched by the same transaction receives the same value. MEASURED: an INSERT followed by an
-- UPDATE inside one transaction left `updated_at` byte-identical, so the optimistic-concurrency
-- check in `update_student()` compared a value against itself and accepted a stale write. Outside
-- a single-statement transaction the bug is invisible, which is why it survived until a test held
-- a transaction open across two saves.
--
-- `clock_timestamp()` is the wall clock at the moment the row is written. It still advances for
-- every row, it is unaffected by the transaction start time, and it is what a column named
-- "updated_at" is understood to mean.
--
-- Scope: this replaces the shared trigger function, so every table with a *_set_updated_at trigger
-- inherits the correction. That is the intent — the transaction-timestamp behaviour was wrong for
-- all of them — and the audit triggers that compare old/new values are unaffected because they
-- read to_jsonb of the row, not the clock.
create or replace function public.set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;

revoke all on function public.set_updated_at() from public, anon, authenticated;
