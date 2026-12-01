export const SCHOOL_TYPES = [
  { value: "primary", label: "Primary school" },
  { value: "secondary", label: "Secondary school" },
  { value: "combined", label: "Primary and secondary" },
];

export const REGIONS = [
  "Arusha", "Dar es Salaam", "Dodoma", "Geita", "Iringa", "Kagera", "Katavi", "Kigoma", "Kilimanjaro", "Lindi", "Manyara", "Mara",
  "Mbeya", "Morogoro", "Mtwara", "Mwanza", "Njombe", "Pwani", "Rukwa", "Ruvuma", "Shinyanga", "Simiyu", "Singida", "Songwe", "Tabora",
  "Tanga", "Zanzibar Urban/West", "Zanzibar North", "Zanzibar South", "Pemba North", "Pemba South",
];

export const PAYMENT_METHODS = [
  { value: "cash", label: "Cash" },
  { value: "mobile_money", label: "Mobile money" },
  { value: "bank", label: "Bank transfer" },
  { value: "cheque", label: "Cheque" },
];

export const ATTENDANCE_STATUSES = ["present", "absent", "late", "excused"] as const;

/** Standard Tanzanian class names offered as a one-click starting point. */
export const STANDARD_CLASSES = {
  primary: ["Standard I", "Standard II", "Standard III", "Standard IV", "Standard V", "Standard VI", "Standard VII"],
  secondary: ["Form I", "Form II", "Form III", "Form IV", "Form V", "Form VI"],
};

export const DATE_FORMATS = [
  { value: "dd MMM yyyy", label: "05 Mar 2026" },
  { value: "dd/MM/yyyy", label: "05/03/2026" },
  { value: "yyyy-MM-dd", label: "2026-03-05" },
];

