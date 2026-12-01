# Advanced Fee Engine — Design Document

## 1. Audit of Existing Model

| Table/View | Current Capability | Gap |
|---|---|---|
| `fee_categories` | Name + code | No fee-type classification |
| `fee_structures` | Academic year + optional class | No billing cycle, installment, or version support |
| `fee_items` | Category + amount + optional term | No compulsory/optional flag, no effective dates, no student override, no billing cycle |
| `invoices` | One per student per structure per term | No fee snapshot, no installment schedule |
| `invoice_items` | Description + amount | No link back to fee_item, no snapshot of original rule |
| `invoice_balances` | View: total + adjustments − payments | Works correctly — no changes needed |
| `financial_adjustments` | discount/waiver/penalty/correction | Works correctly — extend with rule references |
| `payments` / `payment_allocations` | Idempotent settlement | Works correctly — no changes needed |
| `receipts` | Auto-issued on payment | Works correctly — no changes needed |
| `guardians` / `student_guardians` | Verified guardian links | Enables sibling detection |

**Decision: EXTEND, do not replace.** The existing ledger is solid. We add new tables alongside and enhance existing ones with additive columns.

## 2. Schema Extensions

### 2.1 Enhanced `fee_items` (additive columns)

```sql
ALTER TABLE fee_items ADD COLUMN
  is_compulsory boolean NOT NULL DEFAULT true,
  billing_cycle text NOT NULL DEFAULT 'term'
    CHECK (billing_cycle IN ('annual','term','monthly','one_time','custom')),
  effective_from date NOT NULL DEFAULT current_date,
  effective_until date,
  description text;  -- human-readable fee head name override
```

### 2.2 New: `fee_item_students` (individual student assignment)

For optional fee items that only apply to specific students (e.g., transport by route, boarding, optional activities).

```sql
CREATE TABLE fee_item_students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  fee_item_id uuid NOT NULL,
  student_id uuid NOT NULL,
  is_opted_in boolean NOT NULL DEFAULT true,
  custom_amount numeric(14,2),  -- NULL = use fee_item.amount
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id, fee_item_id) REFERENCES fee_items(school_id, id) ON DELETE CASCADE,
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  UNIQUE (school_id, fee_item_id, student_id)
);
```

### 2.3 New: `discount_rules` (configurable discount policies)

```sql
CREATE TABLE discount_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sibling','early_payment','employee_child','staff','custom')),
  -- For siblings: nth_child (2=second child, 3=third, NULL=all siblings)
  nth_child int CHECK (nth_child IS NULL OR nth_child BETWEEN 2 AND 10),
  -- Discount type
  discount_type text NOT NULL CHECK (discount_type IN ('percentage','fixed')),
  discount_value numeric(14,2) NOT NULL CHECK (discount_value > 0),
  -- Percentage cap (for percentage discounts, max absolute amount)
  max_amount numeric(14,2) CHECK (max_amount IS NULL OR max_amount > 0),
  -- Scope: which fee categories does this apply to? NULL = all
  fee_category_ids uuid[],
  -- Effective period
  academic_year_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years(school_id, id)
);
```

### 2.4 New: `student_scholarships` (per-student financial aid)

```sql
CREATE TABLE student_scholarships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  student_id uuid NOT NULL,
  name text NOT NULL,  -- e.g. "Academic Merit Scholarship"
  kind text NOT NULL CHECK (kind IN ('scholarship','bursary','waiver','hardship')),
  discount_type text NOT NULL CHECK (discount_type IN ('percentage','fixed','full')),
  discount_value numeric(14,2) NOT NULL DEFAULT 0,
  max_amount numeric(14,2),
  -- Scope
  fee_category_ids uuid[],  -- NULL = all categories
  academic_year_id uuid NOT NULL,
  term_id uuid,  -- NULL = all terms
  -- Approval
  status text NOT NULL DEFAULT 'approved'
    CHECK (status IN ('pending','approved','rejected','revoked')),
  approved_by uuid REFERENCES auth.users(id),
  approved_at timestamptz,
  reason text NOT NULL,
  effective_from date NOT NULL,
  effective_until date,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years(school_id, id)
);
```

### 2.5 New: `late_fee_rules` (configurable penalties)

```sql
CREATE TABLE late_fee_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT false,  -- DISABLED by default
  grace_days int NOT NULL DEFAULT 0 CHECK (grace_days BETWEEN 0 AND 90),
  penalty_type text NOT NULL CHECK (penalty_type IN ('fixed','percentage')),
  penalty_value numeric(14,2) NOT NULL CHECK (penalty_value > 0),
  max_penalty numeric(14,2) CHECK (max_penalty IS NULL OR max_penalty > 0),
  frequency text NOT NULL DEFAULT 'one_time'
    CHECK (frequency IN ('one_time','monthly','weekly')),
  min_overdue_balance numeric(14,2) NOT NULL DEFAULT 0,
  -- Scope
  academic_year_id uuid,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
);
```

### 2.6 New: `invoice_fee_snapshots` (immutable fee snapshot per invoice)

```sql
CREATE TABLE invoice_fee_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  fee_item_id uuid,  -- NULL for ad-hoc items
  fee_category_id uuid,
  description text NOT NULL,
  original_amount numeric(14,2) NOT NULL,
  discount_amount numeric(14,2) NOT NULL DEFAULT 0,
  scholarship_amount numeric(14,2) NOT NULL DEFAULT 0,
  net_amount numeric(14,2) NOT NULL,
  is_compulsory boolean NOT NULL DEFAULT true,
  billing_cycle text,
  discount_rule_id uuid,
  scholarship_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id, invoice_id) REFERENCES invoices(school_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (school_id, discount_rule_id) REFERENCES discount_rules(school_id, id),
  FOREIGN KEY (school_id, scholarship_id) REFERENCES student_scholarships(school_id, id)
);
```

### 2.7 New: `installment_schedules` (attached to invoices)

```sql
CREATE TABLE installment_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  installment_number int NOT NULL CHECK (installment_number >= 1),
  due_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (school_id, invoice_id) REFERENCES invoices(school_id, id) ON DELETE RESTRICT,
  UNIQUE (school_id, invoice_id, installment_number)
);
```

**Design choice:** Installments are schedules attached to a parent invoice, NOT separate invoices. This avoids duplicating balances and keeps payment allocation working against a single invoice total. The invoice's `total_amount` equals the sum of all installments.

## 3. Calculation Order

```
1. Base compulsory fees         (fee_items WHERE is_compulsory)
2. Optional charges             (fee_items WHERE NOT is_compulsory AND student opted in)
3. Subtotal                     (sum of 1 + 2)
4. Eligible discounts           (discount_rules applied to subtotal)
5. Scholarships/aid             (student_scholarships applied after discounts)
6. Late penalties               (late_fee_rules, only if overdue and enabled)
7. Net payable                  (subtotal - discounts - scholarships + penalties)
```

All arithmetic uses `NUMERIC(14,2)` — never floating point.

## 4. Sibling Detection

Siblings share a `guardian_id` in `student_guardians`. A sibling discount applies when:
1. The same guardian has ≥2 children with `status = 'enrolled'` in the same school
2. The discount rule specifies which child number gets which discount
3. Children are ordered by enrollment date (oldest = full price, second = discount)

## 5. Backward Compatibility

- Existing `fee_items` get `is_compulsory = true`, `billing_cycle = 'term'` by default
- Existing `invoices` work unchanged — `invoice_balances` view is not modified
- Existing `generate_invoices()` function signature is preserved
- New snapshot table is populated alongside existing `invoice_items`
- Old reports continue to work; new reports add discount/scholarship breakdown

## 6. Invoice Immutability

Once issued, an invoice's `invoice_fee_snapshots` and `invoice_items` are **never modified**. Fee structure changes only affect future invoices. Corrections use the existing `adjust_invoice()` / `void_invoice()` flow.

## 7. Late Fee Idempotency

Each late-fee application creates a `financial_adjustment` with `kind = 'penalty'`. The late-fee calculator checks for existing penalty adjustments before adding new ones, ensuring repeated cron runs do not stack penalties.
