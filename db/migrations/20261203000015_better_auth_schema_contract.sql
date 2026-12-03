-- Better Auth 1.7.29 declares the encrypted two-factor secret as an indexed
-- adapter field. Keep the migrated schema aligned with the installed model;
-- this is additive and does not expose the secret to application roles.
create index if not exists better_auth_two_factor_secret_idx
  on better_auth."twoFactor" (secret);
