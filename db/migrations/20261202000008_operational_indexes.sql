-- Indexes justified by bounded review, reservation, deletion and reconciliation queries.
create index if not exists unmatched_school_review_idx on public.unmatched_payments(school_id,status,last_seen_at desc,id) where domain='school_fee';
create index if not exists unmatched_platform_review_idx on public.unmatched_payments(status,last_seen_at desc,id) where domain='platform_subscription';
create index if not exists uploaded_files_school_active_idx on public.uploaded_files(school_id,created_at desc,id) where deletion_status='active';
create unique index if not exists unmatched_resolved_payment_once_idx on public.unmatched_payments(resolved_payment_id) where resolved_payment_id is not null and status='applied';
