
-- ============================================================================
-- Corrective migration: Restore historical provider identity.
--
-- The previous migration relabeled historical Selcom orders as AzamPay.
-- Historical transactions must retain their original provider identity.
--
-- New gateway orders must continue to use AzamPay exclusively.
-- ============================================================================


-- ============================================================================
-- 1. Allow both historical Selcom and current AzamPay provider identities.
-- ============================================================================

ALTER TABLE public.gateway_orders
  DROP CONSTRAINT IF EXISTS gateway_orders_provider_check;

ALTER TABLE public.gateway_orders
  ADD CONSTRAINT gateway_orders_provider_check
  CHECK (provider IN ('selcom', 'azampay'));


-- ============================================================================
-- 2. Restore historical Selcom orders.
--
-- IMPORTANT:
-- - gateway_orders uses initiated_at, NOT created_at.
-- - Only closed orders initiated before the AzamPay switch are restored.
-- - Supports multiple migration tracking systems for portability.
-- ============================================================================

DO $$
DECLARE
  v_switch_at timestamptz;
  v_local_exists boolean;
  v_supabase_exists boolean;
BEGIN

  -- Strategy 1: Check custom local migration tracker
  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = '_local_migrations'
  ) INTO v_local_exists;

  IF v_local_exists THEN
    EXECUTE format(
      'SELECT applied_at FROM public._local_migrations WHERE name = %L',
      '20261130000001_azampay_provider_switch.sql'
    ) INTO v_switch_at;
  END IF;

  -- Strategy 2: Check Supabase migration tracker
  IF v_switch_at IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations'
    ) INTO v_supabase_exists;

    IF v_supabase_exists THEN
      EXECUTE format(
        'SELECT executed_at FROM supabase_migrations.schema_migrations WHERE name = %L',
        '20261130000001_azampay_provider_switch'
      ) INTO v_switch_at;
    END IF;
  END IF;

  -- Strategy 3: Use the migration file timestamp as a safe default.
  -- The AzamPay switch migration was created on 2026-11-30.
  -- All orders before this date that are labeled 'azampay' are actually Selcom.
  IF v_switch_at IS NULL THEN
    v_switch_at := '2026-11-30 00:00:00+00'::timestamptz;
    RAISE NOTICE 'Using default cutoff % for Selcom restoration (no migration tracker found)', v_switch_at;
  END IF;

  UPDATE public.gateway_orders
     SET provider = 'selcom'
   WHERE provider = 'azampay'
     AND status IN ('paid', 'failed', 'cancelled', 'expired')
     AND initiated_at < v_switch_at;

END $$;


-- ============================================================================
-- 3. Ensure all newly created gateway orders use AzamPay.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.create_gateway_order(
  p_school uuid,
  p_student uuid,
  p_invoice uuid,
  p_amount numeric,
  p_buyer_name text,
  p_buyer_phone text,
  p_buyer_email text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order text;
  v_token text;
  v_currency text;
  v_outstanding numeric(14, 2);
BEGIN

  IF NOT public.has_permission(p_school, 'finance.record_payment') THEN
    RAISE EXCEPTION 'Permission denied'
      USING errcode = '42501';
  END IF;

  IF COALESCE(
    (SELECT value
       FROM public.system_settings
      WHERE key = 'online_payments_enabled'),
    'off'
  ) <> 'on' THEN
    RAISE EXCEPTION 'Online payments are switched off for this platform'
      USING errcode = '55000';
  END IF;

  IF p_amount IS NULL
     OR p_amount <= 0
     OR p_amount <> ROUND(p_amount, 2) THEN
    RAISE EXCEPTION 'Amount must be positive with at most 2 decimals'
      USING errcode = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.students
     WHERE school_id = p_school
       AND id = p_student
       AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'Student not found'
      USING errcode = 'P0002';
  END IF;

  IF p_invoice IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.invoices
        WHERE school_id = p_school
          AND id = p_invoice
          AND student_id = p_student
          AND status = 'issued'
     ) THEN
    RAISE EXCEPTION 'Invoice not found for this student'
      USING errcode = 'P0002';
  END IF;

  SELECT currency
    INTO v_currency
    FROM public.school_settings
   WHERE school_id = p_school;

  IF v_currency IS NULL THEN
    RAISE EXCEPTION 'School settings missing'
      USING errcode = 'P0002';
  END IF;

  SELECT COALESCE(
    SUM(b.balance) FILTER (
      WHERE b.status = 'issued'
        AND b.balance > 0
        AND b.currency = v_currency
    ),
    0
  )
    INTO v_outstanding
    FROM public.invoice_balances b
   WHERE b.school_id = p_school
     AND b.student_id = p_student
     AND (p_invoice IS NULL OR b.invoice_id = p_invoice);

  IF v_outstanding < p_amount THEN
    RAISE EXCEPTION
      'Online order exceeds the outstanding balance (%)',
      v_outstanding
      USING errcode = '22023';
  END IF;

  v_order :=
    'pay'
    || TO_CHAR(NOW(), 'YYMMDD')
    || '-'
    || SUBSTR(REPLACE(GEN_RANDOM_UUID()::text, '-', ''), 1, 8);

  v_token := REPLACE(GEN_RANDOM_UUID()::text, '-', '');

  INSERT INTO public.gateway_orders (
    school_id,
    student_id,
    invoice_id,
    order_id,
    public_token,
    provider,
    amount,
    currency,
    buyer_name,
    buyer_phone,
    buyer_email,
    initiated_by
  )
  VALUES (
    p_school,
    p_student,
    p_invoice,
    v_order,
    v_token,
    'azampay',
    p_amount,
    v_currency,
    NULLIF(BTRIM(COALESCE(p_buyer_name, '')), ''),
    p_buyer_phone,
    NULLIF(BTRIM(COALESCE(p_buyer_email, '')), ''),
    auth.uid()
  );

  INSERT INTO public.gateway_events (
    school_id,
    order_id,
    kind,
    payload,
    result
  )
  VALUES (
    p_school,
    v_order,
    'create',
    JSONB_BUILD_OBJECT(
      'amount', p_amount::text,
      'currency', v_currency,
      'student_id', p_student::text,
      'invoice_id', p_invoice::text
    ),
    'created'
  );

  RETURN JSONB_BUILD_OBJECT(
    'order_id', v_order,
    'public_token', v_token
  );

END;
$$;


-- ============================================================================
-- END OF CORRECTIVE MIGRATION
-- ============================================================================
