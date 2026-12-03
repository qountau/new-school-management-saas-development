-- Forward-only migration 78: the auto-invoicing job log is global operational
-- data (no school_id). It must not be a readable table for every signed-in
-- tenant; the tracked job function runs as the table owner and is unaffected.
alter table public.auto_invoice_runs enable row level security;
revoke all on table public.auto_invoice_runs from public,anon,authenticated;
