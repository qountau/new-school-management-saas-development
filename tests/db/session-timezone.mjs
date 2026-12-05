// The product decides what "today" is in the SCHOOL's timezone (Africa/Dar_es_Salaam, UTC+3):
// S2-026 fixed the late-fee sweep to stop borrowing the caller's session date, and S2-054 made
// the payment date a school-calendar day. A test that dates money with current_date is
// therefore asking the product for a BACKDATED entry during the three hours a day when UTC has
// not yet rolled over -- green all morning, red after 21:00 UTC. The product is right; the
// session zone was the drift. Pin it at connect time so the tests and the product agree on
// "today" no matter what hour the suite runs.
const zone = "Africa/Dar_es_Salaam";
for (const key of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "AUTH_DATABASE_URL", "RUNTIME_DATABASE_URL"]) {
  const raw = process.env[key];
  if (!raw || /[?&]options=/.test(raw)) continue;
  try {
    const url = new URL(raw);
    url.searchParams.set("options", `-c timezone=${zone}`);
    process.env[key] = url.toString();
  } catch { /* not a URL: leave it alone */ }
}
