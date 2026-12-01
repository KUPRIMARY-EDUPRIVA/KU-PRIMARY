-- Rename the imported Supabase schema after all Phase 2-5 migrations have
-- been applied. Imported data and policies are preserved; only object names
-- change. Runtime clients must be deployed after this migration.
BEGIN;

DO $rename_preflight$
DECLARE
  old_table record;
  target_name text;
BEGIN
  IF to_regclass('public.firebase_migration_control') IS NULL OR
     to_regnamespace('firebase_migration_private') IS NULL THEN
    RAISE EXCEPTION 'Phase 2-5 schema and RLS prerequisites are required';
  END IF;
  IF to_regclass('public.edupriva_control') IS NOT NULL OR
     to_regnamespace('edupriva_private') IS NOT NULL OR
     to_regprocedure('public.edupriva_check_auth_rate_limit(text,integer,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'The clean-name schema already exists';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.firebase_migration_control
    WHERE key = 'phase6_clean_schema_version'
  ) THEN
    RAISE EXCEPTION 'Phase 6 schema rename is already recorded';
  END IF;

  FOR old_table IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename LIKE 'firebase_migration_%'
  LOOP
    target_name := 'edupriva_' || substr(old_table.tablename, length('firebase_migration_') + 1);
    IF to_regclass(format('%I.%I', 'public', target_name)) IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot rename public.%: public.% already exists',
        old_table.tablename, target_name;
    END IF;
  END LOOP;

  IF to_regprocedure('public.firebase_migration_check_auth_rate_limit(text,integer,integer)') IS NULL THEN
    RAISE EXCEPTION 'Phase 3 Auth rate-limit function is required';
  END IF;
END;
$rename_preflight$;

ALTER SCHEMA firebase_migration_private RENAME TO edupriva_private;

DO $rename_tables$
DECLARE
  old_table record;
  target_name text;
BEGIN
  FOR old_table IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename LIKE 'firebase_migration_%'
    ORDER BY tablename
  LOOP
    target_name := 'edupriva_' || substr(old_table.tablename, length('firebase_migration_') + 1);
    EXECUTE format('ALTER TABLE public.%I RENAME TO %I', old_table.tablename, target_name);
  END LOOP;
END;
$rename_tables$;

ALTER FUNCTION public.firebase_migration_check_auth_rate_limit(text, integer, integer)
  RENAME TO edupriva_check_auth_rate_limit;

DO $rename_constraints$
DECLARE
  item record;
  target_name text;
BEGIN
  FOR item IN
    SELECT n.nspname, r.relname, c.conname
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND c.conname LIKE 'firebase_migration_%'
  LOOP
    target_name := 'edupriva_' || substr(item.conname, length('firebase_migration_') + 1);
    EXECUTE format(
      'ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I',
      item.nspname, item.relname, item.conname, target_name
    );
  END LOOP;
END;
$rename_constraints$;

DO $rename_indexes$
DECLARE
  item record;
  target_name text;
BEGIN
  FOR item IN
    SELECT n.nspname, r.relname
    FROM pg_class r
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND r.relkind IN ('i', 'I')
      AND r.relname LIKE 'firebase_migration_%'
  LOOP
    target_name := 'edupriva_' || substr(item.relname, length('firebase_migration_') + 1);
    EXECUTE format('ALTER INDEX %I.%I RENAME TO %I', item.nspname, item.relname, target_name);
  END LOOP;
END;
$rename_indexes$;

DO $rename_policies$
DECLARE
  item record;
  target_name text;
BEGIN
  FOR item IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND policyname LIKE 'firebase_migration_%'
  LOOP
    target_name := 'edupriva_' || substr(item.policyname, length('firebase_migration_') + 1);
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I RENAME TO %I',
      item.policyname, item.schemaname, item.tablename, target_name
    );
  END LOOP;
END;
$rename_policies$;

DO $rename_triggers$
DECLARE
  item record;
  target_name text;
BEGIN
  FOR item IN
    SELECT n.nspname, r.relname, t.tgname
    FROM pg_trigger t
    JOIN pg_class r ON r.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND NOT t.tgisinternal
      AND t.tgname LIKE 'firebase_migration_%'
  LOOP
    target_name := 'edupriva_' || substr(item.tgname, length('firebase_migration_') + 1);
    EXECUTE format(
      'ALTER TRIGGER %I ON %I.%I RENAME TO %I',
      item.tgname, item.nspname, item.relname, target_name
    );
  END LOOP;
END;
$rename_triggers$;

CREATE OR REPLACE FUNCTION edupriva_private.has_school_access(
  p_source_project text,
  p_school_id text,
  p_roles text[]
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.edupriva_user_tenant_memberships AS membership
        WHERE membership.auth_user_id = (SELECT auth.uid())
          AND membership.source_project = p_source_project
          AND membership.school_id = p_school_id
          AND (p_roles IS NULL OR membership.role = ANY (p_roles))
      )
      OR EXISTS (
        SELECT 1
        FROM public.edupriva_platform_admin_memberships AS platform_admin
        WHERE platform_admin.auth_user_id = (SELECT auth.uid())
          AND platform_admin.source_project = p_source_project
      )
    );
$function$;

CREATE OR REPLACE FUNCTION public.edupriva_check_auth_rate_limit(
  p_bucket_key text,
  p_limit integer,
  p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  is_allowed boolean;
BEGIN
  IF p_bucket_key IS NULL OR length(p_bucket_key) < 1 OR length(p_bucket_key) > 128 OR
     p_limit < 1 OR p_limit > 1000 OR
     p_window_seconds < 1 OR p_window_seconds > 86400 THEN
    RAISE EXCEPTION 'Invalid Auth migration rate-limit arguments';
  END IF;

  DELETE FROM public.edupriva_auth_rate_limits
  WHERE window_started_at < v_now - interval '1 day';

  INSERT INTO public.edupriva_auth_rate_limits AS existing (
    bucket_key, window_started_at, attempt_count
  )
  VALUES (p_bucket_key, v_now, 1)
  ON CONFLICT (bucket_key) DO UPDATE
  SET window_started_at = CASE
        WHEN existing.window_started_at <= v_now - pg_catalog.make_interval(secs => p_window_seconds)
          THEN v_now
        ELSE existing.window_started_at
      END,
      attempt_count = CASE
        WHEN existing.window_started_at <= v_now - pg_catalog.make_interval(secs => p_window_seconds)
          THEN 1
        ELSE existing.attempt_count + 1
      END
  RETURNING attempt_count <= p_limit INTO is_allowed;

  RETURN is_allowed;
END;
$function$;

INSERT INTO public.edupriva_control (key, value)
VALUES ('phase6_clean_schema_version', '1');

DO $rename_postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_tables
    WHERE schemaname = 'public' AND tablename LIKE 'firebase_migration_%'
  ) OR to_regnamespace('firebase_migration_private') IS NOT NULL OR
     to_regprocedure('public.firebase_migration_check_auth_rate_limit(text,integer,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'Phase 6 left migration-era database object names behind';
  END IF;
  IF to_regclass('public.edupriva_control') IS NULL OR
     to_regprocedure('public.edupriva_check_auth_rate_limit(text,integer,integer)') IS NULL OR
     to_regprocedure('edupriva_private.has_school_access(text,text,text[])') IS NULL THEN
    RAISE EXCEPTION 'Phase 6 clean-name schema postflight failed';
  END IF;
END;
$rename_postflight$;

COMMIT;
