/** Canonical application catalogue; keys mirror public.permissions and provisioning SQL. */

export const PERMISSIONS = [
  { key: "academics.manage", module: "academics", description: "Manage years, terms, classes, streams and subjects" },
  { key: "academics.view", module: "academics", description: "View academic structure and teacher assignments" },
  { key: "academics.manage_grading", module: "academics", description: "Create, edit and delete grading scales" },
  { key: "announcements.manage", module: "communication", description: "Publish announcements" },
  { key: "attendance.correct", module: "attendance", description: "Correct submitted attendance" },
  { key: "attendance.record", module: "attendance", description: "Record daily attendance" },
  { key: "attendance.view", module: "attendance", description: "View attendance records" },
  { key: "audit.view", module: "administration", description: "View the school audit log" },
  { key: "documents.manage", module: "students", description: "Upload and remove student documents" },
  { key: "documents.view", module: "students", description: "View student documents" },
  { key: "finance.approve_expense", module: "finance", description: "Approve or reject expenses recorded by others" },
  { key: "finance.approve_refund", module: "finance", description: "Reverse payments and approve refunds" },
  { key: "finance.manage_expenses", module: "finance", description: "Record and void expenses" },
  { key: "finance.manage_fees", module: "finance", description: "Manage fee structures, invoices and adjustments" },
  { key: "finance.record_payment", module: "finance", description: "Record payments and issue receipts" },
  { key: "finance.view", module: "finance", description: "View invoices, payments and balances" },
  { key: "finance.void_approved_expense", module: "finance", description: "Void an approved expense that is already in the books" },
  { key: "guardians.manage", module: "students", description: "Create and edit guardians and link them to students" },
  { key: "members.manage", module: "administration", description: "Invite, suspend and assign roles to members" },
  { key: "messages.send", module: "communication", description: "Send messages to guardians" },
  { key: "reports.export", module: "reports", description: "Export data to CSV" },
  { key: "reports.view", module: "reports", description: "View reports and dashboards" },
  { key: "results.approve", module: "examinations", description: "Approve examination results" },
  { key: "results.enter_marks", module: "examinations", description: "Enter examination marks" },
  { key: "results.manage_remarks", module: "examinations", description: "Write termly teacher remarks on report cards" },
  { key: "results.view", module: "examinations", description: "View examination results" },
  { key: "roles.manage", module: "administration", description: "Create and edit custom roles" },
  { key: "settings.manage", module: "administration", description: "Manage school profile, settings and campuses" },
  { key: "staff.manage", module: "staff", description: "Manage employees and departments" },
  { key: "staff.view", module: "staff", description: "View employee records" },
  { key: "students.archive", module: "students", description: "Archive or change student status" },
  { key: "students.create", module: "students", description: "Register and admit students" },
  { key: "students.update", module: "students", description: "Edit student records" },
  { key: "students.view", module: "students", description: "View student records" },
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number]["key"];
const ALL = PERMISSIONS.map((permission) => permission.key) as PermissionKey[];
export type RoleTemplate = { key: string; name: string; description: string; permissions: PermissionKey[] };
export const ROLE_TEMPLATES: RoleTemplate[] = [
  { key: "school_owner", name: "School Owner", description: "Canonical provisioned role template.", permissions: ALL },
  { key: "headmaster", name: "Headmaster / Headmistress", description: "Canonical provisioned role template.", permissions: ["academics.manage", "academics.manage_grading", "academics.view", "announcements.manage", "attendance.correct", "attendance.record", "attendance.view", "audit.view", "documents.manage", "documents.view", "finance.approve_expense", "finance.approve_refund", "finance.view", "guardians.manage", "members.manage", "messages.send", "reports.export", "reports.view", "results.approve", "results.manage_remarks", "results.view", "staff.manage", "staff.view", "students.archive", "students.create", "students.update", "students.view"] },
  { key: "school_admin", name: "School Administrator", description: "Canonical provisioned role template.", permissions: ["academics.manage", "academics.manage_grading", "academics.view", "announcements.manage", "attendance.record", "attendance.view", "documents.manage", "documents.view", "guardians.manage", "members.manage", "messages.send", "reports.view", "settings.manage", "staff.manage", "staff.view", "students.archive", "students.create", "students.update", "students.view"] },
  { key: "academic_officer", name: "Academic Officer", description: "Canonical provisioned role template.", permissions: ["academics.manage", "academics.view", "announcements.manage", "attendance.correct", "attendance.view", "messages.send", "reports.view", "results.approve", "results.enter_marks", "results.view", "students.view"] },
  { key: "teacher", name: "Teacher", description: "Canonical provisioned role template.", permissions: ["academics.view", "attendance.record", "attendance.view", "results.enter_marks", "results.manage_remarks", "results.view", "students.view"] },
  { key: "accountant", name: "Accountant / Bursar", description: "Canonical provisioned role template.", permissions: ["finance.manage_expenses", "finance.manage_fees", "finance.record_payment", "finance.view", "reports.export", "reports.view", "students.view"] },
  { key: "receptionist", name: "Receptionist", description: "Canonical provisioned role template.", permissions: ["attendance.view", "guardians.manage", "students.create", "students.view"] },
  { key: "parent", name: "Parent / Guardian", description: "Portal access is determined by the linked record, not broad permissions.", permissions: [] },
  { key: "student", name: "Student", description: "Portal access is determined by the linked record, not broad permissions.", permissions: [] },
];

export const PLANS = [
  { key: "starter", name: "Starter", priceMonthly: "50000.00", maxStudents: 200, maxUsers: 15 },
  { key: "standard", name: "Standard", priceMonthly: "120000.00", maxStudents: 800, maxUsers: 60 },
  { key: "premium", name: "Premium", priceMonthly: "250000.00", maxStudents: null, maxUsers: null },
] as const;

export const DEFAULT_SCALES = [
  {
    name: "Secondary (NECTA O-Level style)",
    isDefault: true,
    items: [
      ["A", 75, 100, "Excellent"], ["B", 65, 74.99, "Very good"], ["C", 45, 64.99, "Good"],
      ["D", 30, 44.99, "Satisfactory"], ["F", 0, 29.99, "Fail"],
    ],
  },
  {
    name: "Primary (PSLE style)",
    isDefault: false,
    items: [
      ["A", 81, 100, "Excellent"], ["B", 61, 80.99, "Very good"], ["C", 41, 60.99, "Good"],
      ["D", 21, 40.99, "Satisfactory"], ["E", 0, 20.99, "Fail"],
    ],
  },
] as const;

