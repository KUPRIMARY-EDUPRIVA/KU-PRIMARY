-- Server-only per-school SMS provider selection.
-- Provider API credentials remain in Netlify environment variables.
BEGIN;

DO $sms_provider_preflight$
BEGIN
  IF to_regclass('public.firebase_migration_control') IS NULL OR
     to_regclass('public.firebase_migration_schools') IS NULL OR
     to_regclass('public.firebase_migration_schools_school_id_unique') IS NULL THEN
    RAISE EXCEPTION 'Phase 5A shared school identity is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.firebase_migration_control
    WHERE key = 'phase5_shared_tenant_schema_version'
      AND value = '1'
  ) THEN
    RAISE EXCEPTION 'Phase 5A shared-tenant schema is required';
  END IF;
  IF to_regclass('public.sms_provider_settings') IS NOT NULL OR
     EXISTS (
       SELECT 1
       FROM public.firebase_migration_control
       WHERE key = 'phase5_sms_provider_settings_version'
     ) THEN
    RAISE EXCEPTION 'SMS provider settings schema already exists';
  END IF;
END;
$sms_provider_preflight$;

CREATE TABLE public.sms_provider_settings (
  school_id text PRIMARY KEY
    REFERENCES public.firebase_migration_schools (school_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  provider text NOT NULL
    CHECK (provider IN ('africastalking', 'celcom', 'local_sim')),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.sms_provider_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sms_provider_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sms_provider_settings TO service_role;

INSERT INTO public.firebase_migration_control (key, value)
VALUES ('phase5_sms_provider_settings_version', '1');

DO $sms_provider_postflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'sms_provider_settings'
      AND c.relrowsecurity
  ) OR
     has_table_privilege('authenticated', 'public.sms_provider_settings', 'SELECT') OR
     has_table_privilege('anon', 'public.sms_provider_settings', 'SELECT') OR
     NOT has_table_privilege('service_role', 'public.sms_provider_settings', 'SELECT') OR
     NOT has_table_privilege('service_role', 'public.sms_provider_settings', 'INSERT') THEN
    RAISE EXCEPTION 'SMS provider settings postflight failed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polrelid = 'public.sms_provider_settings'::regclass
  ) THEN
    RAISE EXCEPTION 'SMS provider settings must not have client policies';
  END IF;
END;
$sms_provider_postflight$;

COMMIT;
