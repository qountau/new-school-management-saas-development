export const STAFF_JOIN_ROLE_KEYS = ["teacher", "school_admin", "headmaster", "academic_officer", "accountant", "receptionist"] as const;

export const STAFF_JOIN_ROLES = [
  { value: "teacher", label: "Teacher" },
  { value: "school_admin", label: "School Administrator" },
  { value: "headmaster", label: "Headmaster / Headmistress" },
  { value: "academic_officer", label: "Academic Officer" },
  { value: "accountant", label: "Accountant / Bursar" },
  { value: "receptionist", label: "Receptionist" },
] as const;

export type StaffJoinRole = (typeof STAFF_JOIN_ROLES)[number]["value"];

type DatabaseError = { code?: unknown };
export function staffJoinErrorMessage(error: unknown): string {
  const code = typeof error === "object" && error !== null ? String((error as DatabaseError).code ?? "") : "";
  if (code === "P0002") return "The school invite code is invalid or the school is unavailable.";
  if (code === "23505") return "A join request is already pending for this school.";
  if (code === "23514") return "You already belong to this school.";
  if (code === "22023") return "The requested staff role or profile details are invalid.";
  return "Could not submit the request. Please try again later.";
}

export function staffReviewErrorMessage(error: unknown): string {
  const code = typeof error === "object" && error !== null ? String((error as DatabaseError).code ?? "") : "";
  if (code === "P0002") return "This request is unavailable or was already reviewed.";
  if (code === "42501") return "You are not authorized to review or assign this staff role.";
  if (code === "22023") return "A rejection reason of at least 3 characters is required.";
  if (code === "23514") return "This account already has a school membership.";
  return "Could not review the request. Please try again later.";
}
