export const E2E_EMAIL="browser.acceptance@test.local";
export const E2E_PASSWORD="Browser-Acceptance-42!";
export const E2E_SCHOOL="Browser Acceptance School";
export const E2E_PARENT_EMAIL="browser.parent@test.local";
export const E2E_PARENT_PASSWORD="Browser-Parent-42!";
export const E2E_GUARDIAN_TOKEN=`gi_${"a".repeat(48)}`;
export const E2E_ROLE_PASSWORD="Browser-Role-42!";
export const E2E_JOINER_EMAIL="browser.joiner@test.local";
export const E2E_REJECT_EMAIL="browser.reject@test.local";
/**
 * One person who legitimately belongs to TWO schools: school_admin in the acceptance school and
 * only a teacher in the cross-tenant school. The database suites prove the boundary at SQL level;
 * this account lets the browser ask the same question through the real UI, which is where a
 * stale-context bug (a session that keeps the old school's permissions after a switch) would show.
 */
export const E2E_DUAL_EMAIL="browser.dual-school@test.local";
export const E2E_CROSS_SCHOOL="Cross Tenant Browser School";
/** Owns the cross-tenant school. Deliberately not the acceptance owner: no test should see two schools. */
export const E2E_CROSS_OWNER_EMAIL="browser.cross-owner@test.local";
export const E2E_ROLE_USERS={
 school_admin:"browser.school-admin@test.local",
 headmaster:"browser.headmaster@test.local",
 academic_officer:"browser.academic-officer@test.local",
 teacher:"browser.teacher@test.local",
 accountant:"browser.accountant@test.local",
 receptionist:"browser.receptionist@test.local",
 student:"browser.student@test.local",
 platform_admin:"browser.platform-admin@test.local",
} as const;
