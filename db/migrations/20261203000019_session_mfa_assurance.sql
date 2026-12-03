-- Forward-only migration 63: authoritative MFA completion for the current session.
-- Enrollment state and session age are not proof that this session completed a factor.
create table better_auth.session_assurance(
  session_id text primary key references better_auth.session(id) on delete cascade,
  user_id text not null references better_auth."user"(id) on delete cascade,
  mfa_verified_at timestamptz not null,
  method text not null check(method in ('totp','backup_code'))
);
create index better_auth_session_assurance_user_idx on better_auth.session_assurance(user_id,mfa_verified_at desc);
revoke all on better_auth.session_assurance from public,anon,authenticated,maintenance_service,settlement_service,sms_service;
grant select,insert,update,delete on better_auth.session_assurance to better_auth_runtime;
