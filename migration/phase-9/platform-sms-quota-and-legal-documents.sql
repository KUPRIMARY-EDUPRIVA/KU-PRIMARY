-- Phase 9: enforce paid SMS allowances and publish editable legal documents.
-- Apply after Phase 8's platform finance migration.
BEGIN;

DO $platform_sms_legal_preflight$
BEGIN
  IF to_regclass('public.edupriva_control') IS NULL OR
     to_regclass('public.edupriva_schools') IS NULL OR
     to_regclass('public.edupriva_platform_subscriptions') IS NULL OR
     to_regnamespace('edupriva_private') IS NULL THEN
    RAISE EXCEPTION 'Phase 6 clean schema and Phase 8 platform billing schema are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase8_platform_finance_version' AND value = '1'
  ) THEN
    RAISE EXCEPTION 'Phase 8 platform finance migration is not recorded';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase9_sms_legal_version'
  ) OR to_regclass('public.edupriva_legal_documents') IS NOT NULL
    OR to_regprocedure('public.edupriva_reserve_platform_sms(text,integer)') IS NOT NULL
    OR to_regprocedure('public.edupriva_release_platform_sms(text,integer,timestamptz)') IS NOT NULL THEN
    RAISE EXCEPTION 'Phase 9 SMS quota or legal document objects already exist';
  END IF;
END;
$platform_sms_legal_preflight$;

CREATE FUNCTION public.edupriva_reserve_platform_sms(
  p_school_id text,
  p_units integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  school_source text;
  subscription public.edupriva_platform_subscriptions%ROWTYPE;
  available integer;
BEGIN
  IF p_school_id IS NULL OR pg_catalog.btrim(p_school_id) = ''
     OR p_units IS NULL OR p_units < 1 OR p_units > 10000 THEN
    RAISE EXCEPTION 'Invalid SMS quota reservation';
  END IF;

  SELECT school.source_project INTO school_source
  FROM public.edupriva_schools AS school
  WHERE school.school_id = p_school_id;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'school_not_found');
  END IF;

  SELECT * INTO subscription
  FROM public.edupriva_platform_subscriptions AS current_subscription
  WHERE current_subscription.source_project = school_source
    AND current_subscription.school_id = p_school_id
  FOR UPDATE;

  IF NOT FOUND OR subscription.status <> 'active'
     OR subscription.expires_at <= pg_catalog.clock_timestamp() THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'no_active_subscription',
      'remaining', 0
    );
  END IF;

  available := GREATEST(
    subscription.included_sms + subscription.extra_sms - subscription.sms_used,
    0
  );
  IF p_units > available THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'insufficient_sms',
      'remaining', available
    );
  END IF;

  UPDATE public.edupriva_platform_subscriptions
  SET sms_used = sms_used + p_units,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = subscription.id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'reserved',
    'period_started_at', subscription.period_started_at,
    'remaining', available - p_units
  );
END;
$function$;

CREATE FUNCTION public.edupriva_release_platform_sms(
  p_school_id text,
  p_units integer,
  p_period_started_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  school_source text;
  remaining integer;
BEGIN
  IF p_school_id IS NULL OR pg_catalog.btrim(p_school_id) = ''
     OR p_units IS NULL OR p_units < 1 OR p_units > 10000
     OR p_period_started_at IS NULL THEN
    RAISE EXCEPTION 'Invalid SMS quota release';
  END IF;

  SELECT school.source_project INTO school_source
  FROM public.edupriva_schools AS school
  WHERE school.school_id = p_school_id;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'school_not_found');
  END IF;

  UPDATE public.edupriva_platform_subscriptions AS subscription
  SET sms_used = GREATEST(subscription.sms_used - p_units, 0),
      updated_at = pg_catalog.clock_timestamp()
  WHERE subscription.source_project = school_source
    AND subscription.school_id = p_school_id
    AND subscription.period_started_at = p_period_started_at
  RETURNING subscription.included_sms + subscription.extra_sms - subscription.sms_used
  INTO remaining;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_period');
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'status', 'released',
    'remaining', GREATEST(remaining, 0)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.edupriva_reserve_platform_sms(text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.edupriva_release_platform_sms(text, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.edupriva_reserve_platform_sms(text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.edupriva_release_platform_sms(text, integer, timestamptz)
  TO service_role;

CREATE TABLE public.edupriva_legal_documents (
  document_type text PRIMARY KEY
    CHECK (document_type IN ('terms', 'privacy')),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 160),
  content text NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(content)) BETWEEN 1 AND 50000
  ),
  updated_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

INSERT INTO public.edupriva_legal_documents (document_type, title, content)
VALUES
  (
    'terms',
    'Terms and Conditions',
    'Draft for platform administrator review. By using EduPriva, users agree to access the service only for authorized school and education-related purposes, protect their account credentials, and handle student and staff information only as permitted by their role. Schools are responsible for keeping their account and contact information accurate. These terms must be reviewed and completed by EduPriva before production publication.'
  ),
  (
    'privacy',
    'Privacy Notice',
    'Draft for platform administrator review. EduPriva processes account, school, staff, and student information to provide and secure its school-management services. Access is limited by role and school membership. Schools should ensure that information they provide is accurate and that they have the authority to use it in the platform. This notice must be reviewed and completed by EduPriva before production publication.'
  );

ALTER TABLE public.edupriva_legal_documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY legal_documents_public_read
  ON public.edupriva_legal_documents
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY legal_documents_platform_admin_update
  ON public.edupriva_legal_documents
  FOR UPDATE TO authenticated
  USING (edupriva_private.is_platform_admin())
  WITH CHECK (
    edupriva_private.is_platform_admin()
    AND updated_by = (SELECT auth.uid())
  );

GRANT SELECT ON TABLE public.edupriva_legal_documents TO anon, authenticated;
GRANT UPDATE ON TABLE public.edupriva_legal_documents TO authenticated;
REVOKE ALL ON TABLE public.edupriva_legal_documents FROM anon;
GRANT SELECT ON TABLE public.edupriva_legal_documents TO anon;
GRANT ALL ON TABLE public.edupriva_legal_documents TO service_role;

INSERT INTO public.edupriva_control (key, value)
VALUES ('phase9_sms_legal_version', '1');

COMMIT;
