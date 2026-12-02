-- Corrective migration for Batch 8.
-- Schools legitimately issue invoices after the stated due date (e.g. late
-- term billing or back-dated arrears), so due_on must not be forced to be on
-- or after issued_on. Found by tests/db/security.test.mjs.
alter table public.invoices drop constraint if exists invoices_check1;
