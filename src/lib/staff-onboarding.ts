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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type StaffReviewInput =
  | { ok: true; requestId: string; reason: string | null }
  | { ok: false; message: string };

export function validateStaffReviewInput(requestId: string, reason?: string): StaffReviewInput {
  if (!UUID_PATTERN.test(requestId)) return { ok: false, message: "The staff request is invalid." };
  if (reason === undefined) return { ok: true, requestId, reason: null };
  const trimmed = reason.trim();
  if (trimmed.length < 3 || trimmed.length > 300) {
    return { ok: false, message: "The rejection reason must contain 3 to 300 characters." };
  }
  return { ok: true, requestId, reason: trimmed };
}

export function staffReviewErrorMessage(error: unknown): string {
  const code = typeof error === "object" && error !== null ? String((error as DatabaseError).code ?? "") : "";
  if (code === "P0002") return "This request is unavailable or was already reviewed.";
  if (code === "42501") return "You are not authorized to review or assign this staff role.";
  if (code === "22023") return "The rejection reason must contain 3 to 300 characters.";
  if (code === "23514") return "This account already has a school membership.";
  return "Could not review the request. Please try again later.";
}
