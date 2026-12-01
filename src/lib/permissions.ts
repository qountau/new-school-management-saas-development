/** Single source of truth for permission keys and the default role templates. */

export const PERMISSIONS = [
  { key: "students.view", module: "students", description: "View student records" },
  { key: "students.create", module: "students", description: "Register and admit students" },
  { key: "students.update", module: "students", description: "Edit students, guardians and documents" },
  { key: "students.archive", module: "students", description: "Change student status / archive" },
  { key: "academics.view", module: "academics", description: "View academic structure" },
  { key: "academics.manage", module: "academics", description: "Manage years, terms, classes, subjects" },
  { key: "attendance.view", module: "attendance", description: "View attendance" },
  { key: "attendance.record", module: "attendance", description: "Take daily attendance" },
  { key: "attendance.correct", module: "attendance", description: "Correct recorded attendance" },
  { key: "finance.view", module: "finance", description: "View invoices, payments and balances" },
  { key: "finance.record_payment", module: "finance", description: "Record payments and issue receipts" },
  { key: "finance.manage_fees", module: "finance", description: "Manage fee structures and invoices" },
  { key: "finance.adjust", module: "finance", description: "Apply discounts, waivers and penalties" },
  { key: "finance.approve_refund", module: "finance", description: "Reverse payments and approve refunds" },
  { key: "finance.expenses", module: "finance", description: "Record and view expenses" },
  { key: "results.view", module: "results", description: "View examinations and approved results" },
  { key: "results.enter_marks", module: "results", description: "Enter marks for assigned subjects" },
  { key: "results.manage", module: "results", description: "Create examinations and grading scales" },
  { key: "results.approve", module: "results", description: "Approve or reopen results" },
  { key: "staff.view", module: "staff", description: "View staff records" },
  { key: "staff.manage", module: "staff", description: "Manage employees and departments" },
  { key: "announcements.manage", module: "communication", description: "Publish announcements" },
  { key: "reports.view", module: "reports", description: "View reports" },
  { key: "reports.export", module: "reports", description: "Export reports as CSV" },
  { key: "settings.manage", module: "administration", description: "Manage school settings and campuses" },
  { key: "users.manage", module: "administration", description: "Manage users, roles and permissions" },
  { key: "audit.view", module: "administration", description: "View the audit log" },
  { key: "portal.family", module: "portal", description: "Parent / guardian portal (own children only)" },
  { key: "portal.student", module: "portal", description: "Student portal (own record only)" },
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number]["key"];

const ALL = PERMISSIONS.map((p) => p.key) as PermissionKey[];
const nonPortal = ALL.filter((k) => !k.startsWith("portal."));

export type RoleTemplate = { key: string; name: string; description: string; permissions: PermissionKey[] };

export const ROLE_TEMPLATES: RoleTemplate[] = [
  { key: "owner", name: "School Owner", description: "Full control of the school workspace", permissions: nonPortal },
  {
    key: "headmaster",
    name: "Headmaster / Headmistress",
    description: "Academic and operational leadership",
    permissions: nonPortal.filter((k) => !["users.manage", "settings.manage"].includes(k)),
  },
  {
    key: "administrator",
    name: "School Administrator",
    description: "Day-to-day administration",
    permissions: [
      "students.view", "students.create", "students.update", "students.archive",
      "academics.view", "academics.manage", "attendance.view", "attendance.record", "attendance.correct",
      "finance.view", "staff.view", "staff.manage", "announcements.manage", "reports.view",
      "settings.manage", "users.manage", "results.view",
    ],
  },
  {
    key: "academic_officer",
    name: "Academic Officer",
    description: "Curriculum, examinations and results",
    permissions: ["students.view", "academics.view", "academics.manage", "attendance.view", "results.view", "results.manage", "reports.view"],
  },
  {
    key: "teacher",
    name: "Teacher",
    description: "Classroom teaching, attendance and marks entry",
    permissions: ["students.view", "academics.view", "attendance.view", "attendance.record", "results.view", "results.enter_marks"],
  },
  {
    key: "accountant",
    name: "Accountant / Bursar",
    description: "Fees, payments and expenses",
    permissions: [
      "students.view", "finance.view", "finance.record_payment", "finance.manage_fees", "finance.adjust",
      "finance.expenses", "reports.view", "reports.export",
    ],
  },
  {
    key: "receptionist",
    name: "Receptionist",
    description: "Front desk, admissions and enquiries",
    permissions: ["students.view", "students.create", "attendance.view"],
  },
  { key: "parent", name: "Parent / Guardian", description: "Portal access to own children", permissions: ["portal.family"] },
  { key: "student", name: "Student", description: "Portal access to own record", permissions: ["portal.student"] },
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

