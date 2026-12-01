-- Phase 8: platform billing ledger and corporate valuation data.
-- Apply after migration/phase-6/rename-supabase-tables.sql.
BEGIN;

DO $platform_finance_preflight$
BEGIN
  IF to_regclass('public.edupriva_control') IS NULL OR
     to_regclass('public.edupriva_auth_user_map') IS NULL OR
     to_regclass('public.edupriva_platform_admins') IS NULL OR
     to_regclass('public.edupriva_platform_admin_memberships') IS NULL OR
     to_regclass('public.edupriva_user_tenant_memberships') IS NULL OR
     to_regclass('public.edupriva_schools') IS NULL OR
     to_regclass('public.edupriva_users') IS NULL OR
     to_regnamespace('edupriva_private') IS NULL THEN
    RAISE EXCEPTION 'Phase 6 clean-name schema and Phase 4 platform-admin schema are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase6_clean_schema_version' AND value = '1'
  ) THEN
    RAISE EXCEPTION 'Phase 6 schema rename is not recorded';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase8_platform_finance_version'
  ) OR to_regclass('public.edupriva_company_financials') IS NOT NULL
    OR to_regclass('public.edupriva_valuation_history') IS NOT NULL
    OR to_regclass('public.edupriva_platform_subscriptions') IS NOT NULL
    OR to_regclass('public.edupriva_platform_payments') IS NOT NULL
    OR to_regprocedure('public.edupriva_apply_platform_payment(text,integer,text,numeric,text,text,timestamptz)') IS NOT NULL
    OR to_regprocedure('edupriva_private.is_platform_admin()') IS NOT NULL THEN
    RAISE EXCEPTION 'Phase 8 platform finance objects already exist';
  END IF;
END;
$platform_finance_preflight$;

-- Grant platform-admin status from existing platform-admin rows and imported
-- super-admin profiles, scoped to the source project that owns each account.
INSERT INTO public.edupriva_platform_admin_memberships (auth_user_id, source_project)
SELECT DISTINCT admin.auth_user_id, auth_map.source_project
FROM public.edupriva_platform_admins AS admin
JOIN public.edupriva_auth_user_map AS auth_map
  ON auth_map.auth_user_id = admin.auth_user_id
ON CONFLICT (auth_user_id, source_project) DO NOTHING;

INSERT INTO public.edupriva_platform_admin_memberships (auth_user_id, source_project)
SELECT DISTINCT auth_map.auth_user_id, auth_map.source_project
FROM public.edupriva_users AS app_user
JOIN public.edupriva_auth_user_map AS auth_map
  ON auth_map.source_project = app_user.source_project
 AND auth_map.firebase_uid = app_user.firestore_id
WHERE pg_catalog.lower(pg_catalog.replace(
  COALESCE(app_user.document ->> 'role', ''), '_', '-'
)) IN ('super-admin', 'platform-admin')
   OR app_user.document ->> 'isPlatformAdmin' = 'true'
ON CONFLICT (auth_user_id, source_project) DO NOTHING;

CREATE FUNCTION edupriva_private.is_platform_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.edupriva_platform_admin_memberships AS membership
      WHERE membership.auth_user_id = (SELECT auth.uid())
    );
$function$;

REVOKE ALL ON FUNCTION edupriva_private.is_platform_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION edupriva_private.is_platform_admin() TO authenticated, service_role;

CREATE TABLE public.edupriva_company_financials (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cash_kes numeric(16, 2) CHECK (cash_kes >= 0),
  accounts_receivable_kes numeric(16, 2) CHECK (accounts_receivable_kes >= 0),
  assets_kes numeric(16, 2) CHECK (assets_kes >= 0),
  liabilities_kes numeric(16, 2) CHECK (liabilities_kes >= 0),
  operating_expenses_kes numeric(16, 2) CHECK (operating_expenses_kes >= 0),
  monthly_operating_expenses_kes numeric(16, 2) CHECK (monthly_operating_expenses_kes >= 0),
  monthly_cost_of_goods_kes numeric(16, 2) CHECK (monthly_cost_of_goods_kes >= 0),
  implementation_revenue_kes numeric(16, 2) CHECK (implementation_revenue_kes >= 0),
  premium_modules_revenue_kes numeric(16, 2) CHECK (premium_modules_revenue_kes >= 0),
  partnership_revenue_kes numeric(16, 2) CHECK (partnership_revenue_kes >= 0),
  founder_ownership_percent numeric(5, 2)
    CHECK (founder_ownership_percent BETWEEN 0 AND 100),
  investor_equity_percent numeric(5, 2)
    CHECK (investor_equity_percent BETWEEN 0 AND 100),
  CHECK (
    founder_ownership_percent IS NULL
    OR investor_equity_percent IS NULL
    OR founder_ownership_percent + investor_equity_percent <= 100
  ),
  customer_acquisition_cost_kes numeric(16, 2)
    CHECK (customer_acquisition_cost_kes >= 0),
  monthly_churn_percent numeric(5, 2)
    CHECK (monthly_churn_percent BETWEEN 0 AND 100),
  average_monthly_revenue_per_school_kes numeric(16, 2)
    CHECK (average_monthly_revenue_per_school_kes >= 0),
  target_valuation_kes numeric(18, 2) NOT NULL DEFAULT 1000000000
    CHECK (target_valuation_kes > 0),
  target_date date,
  valuation_method text NOT NULL DEFAULT 'arr_multiple'
    CHECK (valuation_method IN ('arr_multiple', 'dcf', 'asset_based')),
  arr_multiple_conservative numeric(7, 2) NOT NULL DEFAULT 3
    CHECK (arr_multiple_conservative > 0),
  arr_multiple_base numeric(7, 2) NOT NULL DEFAULT 5
    CHECK (arr_multiple_base > 0),
  arr_multiple_optimistic numeric(7, 2) NOT NULL DEFAULT 8
    CHECK (arr_multiple_optimistic > 0),
  dcf_growth_percent numeric(5, 2) NOT NULL DEFAULT 25
    CHECK (dcf_growth_percent BETWEEN -90 AND 500),
  dcf_discount_percent numeric(5, 2) NOT NULL DEFAULT 20
    CHECK (dcf_discount_percent BETWEEN 0 AND 100),
  dcf_terminal_growth_percent numeric(5, 2) NOT NULL DEFAULT 4
    CHECK (dcf_terminal_growth_percent BETWEEN -10 AND 50),
  dcf_forecast_years smallint NOT NULL DEFAULT 5
    CHECK (dcf_forecast_years BETWEEN 1 AND 20),
  updated_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.edupriva_company_financials (id)
VALUES (1);

CREATE TABLE public.edupriva_valuation_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  valuation_method text NOT NULL
    CHECK (valuation_method IN ('arr_multiple', 'dcf', 'asset_based')),
  enterprise_value_kes numeric(18, 2) NOT NULL CHECK (enterprise_value_kes >= 0),
  equity_value_kes numeric(18, 2) NOT NULL CHECK (equity_value_kes >= 0),
  mrr_kes numeric(16, 2) NOT NULL CHECK (mrr_kes >= 0),
  arr_kes numeric(18, 2) NOT NULL CHECK (arr_kes >= 0),
  model_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_by uuid NOT NULL REFERENCES auth.users (id) ON DELETE RESTRICT
);

CREATE TABLE public.edupriva_platform_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_project text NOT NULL CHECK (source_project IN ('ku', 'kiwanja')),
  school_id text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('standard', 'premium', 'enterprise')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
  period_started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  included_sms integer NOT NULL CHECK (included_sms >= 0),
  extra_sms integer NOT NULL DEFAULT 0 CHECK (extra_sms >= 0),
  sms_used integer NOT NULL DEFAULT 0 CHECK (sms_used >= 0),
  last_payment_kes numeric(12, 2) NOT NULL CHECK (last_payment_kes > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_project, school_id)
);

CREATE TABLE public.edupriva_platform_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_project text NOT NULL CHECK (source_project IN ('ku', 'kiwanja')),
  school_id text NOT NULL,
  payment_kind text NOT NULL CHECK (payment_kind IN ('subscription', 'sms_bundle')),
  tier text CHECK (tier IN ('standard', 'premium', 'enterprise')),
  sms_units integer NOT NULL DEFAULT 0 CHECK (sms_units >= 0),
  amount_kes numeric(12, 2) NOT NULL CHECK (amount_kes > 0),
  phone_number text NOT NULL,
  status text NOT NULL DEFAULT 'initiating'
    CHECK (status IN ('initiating', 'pending', 'paid', 'failed', 'needs_review')),
  invoice_number text NOT NULL UNIQUE,
  client_request_id uuid NOT NULL UNIQUE,
  checkout_request_id text UNIQUE,
  merchant_request_id text,
  mpesa_receipt text UNIQUE,
  result_code integer,
  result_description text,
  period_started_at timestamptz,
  expires_at timestamptz,
  requested_by uuid NOT NULL REFERENCES auth.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);

CREATE INDEX edupriva_platform_payments_school_created_idx
  ON public.edupriva_platform_payments (source_project, school_id, created_at DESC);
CREATE INDEX edupriva_platform_payments_paid_at_idx
  ON public.edupriva_platform_payments (paid_at)
  WHERE status = 'paid';
CREATE INDEX edupriva_platform_subscriptions_expiry_idx
  ON public.edupriva_platform_subscriptions (status, expires_at);

ALTER TABLE public.edupriva_company_financials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edupriva_valuation_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edupriva_platform_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edupriva_platform_payments ENABLE ROW LEVEL SECURITY;

CREATE POLICY company_financials_platform_admin_read
  ON public.edupriva_company_financials
  FOR SELECT TO authenticated
  USING (edupriva_private.is_platform_admin());
CREATE POLICY company_financials_platform_admin_insert
  ON public.edupriva_company_financials
  FOR INSERT TO authenticated
  WITH CHECK (edupriva_private.is_platform_admin());
CREATE POLICY company_financials_platform_admin_update
  ON public.edupriva_company_financials
  FOR UPDATE TO authenticated
  USING (edupriva_private.is_platform_admin())
  WITH CHECK (
    edupriva_private.is_platform_admin()
    AND updated_by = (SELECT auth.uid())
  );

CREATE POLICY valuation_history_platform_admin_read
  ON public.edupriva_valuation_history
  FOR SELECT TO authenticated
  USING (edupriva_private.is_platform_admin());
CREATE POLICY valuation_history_platform_admin_insert
  ON public.edupriva_valuation_history
  FOR INSERT TO authenticated
  WITH CHECK (
    edupriva_private.is_platform_admin()
    AND recorded_by = (SELECT auth.uid())
  );

CREATE POLICY platform_subscriptions_authorized_read
  ON public.edupriva_platform_subscriptions
  FOR SELECT TO authenticated
  USING (
    edupriva_private.is_platform_admin()
    OR edupriva_private.has_school_access(
      source_project, school_id,
      ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher']
    )
  );

CREATE POLICY platform_payments_authorized_read
  ON public.edupriva_platform_payments
  FOR SELECT TO authenticated
  USING (
    edupriva_private.is_platform_admin()
    OR edupriva_private.has_school_access(
      source_project, school_id,
      ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher']
    )
  );

GRANT SELECT, INSERT, UPDATE ON TABLE public.edupriva_company_financials TO authenticated;
GRANT SELECT, INSERT ON TABLE public.edupriva_valuation_history TO authenticated;
GRANT SELECT ON TABLE
  public.edupriva_platform_subscriptions,
  public.edupriva_platform_payments
TO authenticated;
REVOKE ALL ON TABLE
  public.edupriva_company_financials,
  public.edupriva_valuation_history,
  public.edupriva_platform_subscriptions,
  public.edupriva_platform_payments
FROM anon;
GRANT ALL ON TABLE
  public.edupriva_company_financials,
  public.edupriva_valuation_history,
  public.edupriva_platform_subscriptions,
  public.edupriva_platform_payments
TO service_role;

CREATE FUNCTION public.edupriva_apply_platform_payment(
  p_checkout_request_id text,
  p_result_code integer,
  p_result_description text,
  p_amount numeric,
  p_receipt text,
  p_phone text,
  p_transaction_date timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  payment public.edupriva_platform_payments%ROWTYPE;
  paid_time timestamptz := COALESCE(p_transaction_date, pg_catalog.clock_timestamp());
  sms_quota integer;
BEGIN
  IF p_checkout_request_id IS NULL OR length(p_checkout_request_id) > 128 THEN
    RAISE EXCEPTION 'Invalid platform checkout reference';
  END IF;

  SELECT * INTO payment
  FROM public.edupriva_platform_payments
  WHERE checkout_request_id = p_checkout_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;
  IF payment.status = 'paid' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'paid', 'duplicate', true);
  END IF;

  IF p_result_code IS DISTINCT FROM 0 THEN
    UPDATE public.edupriva_platform_payments
    SET status = 'failed',
        result_code = p_result_code,
        result_description = pg_catalog.left(COALESCE(p_result_description, ''), 500),
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = payment.id;
    RETURN pg_catalog.jsonb_build_object('status', 'failed');
  END IF;

  IF p_amount IS NULL OR p_amount <> payment.amount_kes
     OR NULLIF(pg_catalog.btrim(p_receipt), '') IS NULL THEN
    UPDATE public.edupriva_platform_payments
    SET status = 'needs_review',
        result_code = p_result_code,
        result_description = 'Success callback amount or receipt did not match the invoice',
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = payment.id;
    RETURN pg_catalog.jsonb_build_object('status', 'needs_review');
  END IF;

  IF payment.payment_kind = 'subscription' THEN
    sms_quota := CASE payment.tier
      WHEN 'standard' THEN 1000
      WHEN 'premium' THEN 2500
      WHEN 'enterprise' THEN 5000
      ELSE NULL
    END;
    IF sms_quota IS NULL THEN
      UPDATE public.edupriva_platform_payments
      SET status = 'needs_review',
          result_code = p_result_code,
          result_description = 'Unknown subscription tier',
          updated_at = pg_catalog.clock_timestamp()
      WHERE id = payment.id;
      RETURN pg_catalog.jsonb_build_object('status', 'needs_review');
    END IF;

    INSERT INTO public.edupriva_platform_subscriptions (
      source_project, school_id, tier, status, period_started_at, expires_at,
      included_sms, extra_sms, sms_used, last_payment_kes, updated_at
    ) VALUES (
      payment.source_project, payment.school_id, payment.tier, 'active',
      paid_time, paid_time + interval '100 days', sms_quota, 0, 0,
      payment.amount_kes, pg_catalog.clock_timestamp()
    )
    ON CONFLICT (source_project, school_id) DO UPDATE
    SET tier = EXCLUDED.tier,
        status = 'active',
        period_started_at = EXCLUDED.period_started_at,
        expires_at = EXCLUDED.expires_at,
        included_sms = EXCLUDED.included_sms,
        extra_sms = 0,
        sms_used = 0,
        last_payment_kes = EXCLUDED.last_payment_kes,
        updated_at = EXCLUDED.updated_at;
  ELSE
    UPDATE public.edupriva_platform_subscriptions
    SET extra_sms = extra_sms + payment.sms_units,
        last_payment_kes = payment.amount_kes,
        updated_at = pg_catalog.clock_timestamp()
    WHERE source_project = payment.source_project
      AND school_id = payment.school_id
      AND status = 'active'
      AND expires_at > paid_time;
    IF NOT FOUND THEN
      UPDATE public.edupriva_platform_payments
      SET status = 'needs_review',
          result_code = p_result_code,
          result_description = 'No active subscription was available for this SMS bundle',
          updated_at = pg_catalog.clock_timestamp()
      WHERE id = payment.id;
      RETURN pg_catalog.jsonb_build_object('status', 'needs_review');
    END IF;
  END IF;

  UPDATE public.edupriva_platform_payments
  SET status = 'paid',
      mpesa_receipt = pg_catalog.btrim(p_receipt),
      result_code = p_result_code,
      result_description = pg_catalog.left(COALESCE(p_result_description, ''), 500),
      phone_number = COALESCE(NULLIF(p_phone, ''), phone_number),
      paid_at = paid_time,
      period_started_at = CASE WHEN payment.payment_kind = 'subscription' THEN paid_time ELSE NULL END,
      expires_at = CASE WHEN payment.payment_kind = 'subscription'
        THEN paid_time + interval '100 days' ELSE NULL END,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = payment.id;

  RETURN pg_catalog.jsonb_build_object('status', 'paid', 'duplicate', false);
END;
$function$;

REVOKE ALL ON FUNCTION public.edupriva_apply_platform_payment(
  text, integer, text, numeric, text, text, timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.edupriva_apply_platform_payment(
  text, integer, text, numeric, text, text, timestamptz
) TO service_role;

INSERT INTO public.edupriva_control (key, value)
VALUES ('phase8_platform_finance_version', '1');

COMMIT;
