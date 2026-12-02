-- The RLS policies for staff_registration_requests already restrict rows to the requester and to people who hold
-- users.manage in that school, but the table was never granted SELECT to the application role. With DB_APP_ROLE
-- enabled that made the owner dashboard, /settings/staff-requests and /join fail with "permission denied".
grant select on public.staff_registration_requests to authenticated;
