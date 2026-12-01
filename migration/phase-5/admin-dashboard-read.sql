-- Phase 5B: read-only access for school administrators to imported dashboard
-- and roster data. Teachers, students and other roles remain denied here.
BEGIN;

DO $admin_dashboard_read_preflight$
DECLARE
  required_tables text[] := ARRAY[
    'firebase_migration_schools',
    'firebase_migration_students',
    'firebase_migration_teachers',
    'firebase_migration_exams',
    'firebase_migration_student_scores'
  ];
  policy_name text;
BEGIN
  IF to_regprocedure('firebase_migration_private.has_school_access(text,text,text[])') IS NULL OR
     to_regclass('public.firebase_migration_control') IS NULL THEN
    RAISE EXCEPTION 'Phase 4 school access helper and migration control are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.firebase_migration_control
    WHERE key = 'phase5_shared_tenant_schema_version'
      AND value = '1'
  ) THEN
    RAISE EXCEPTION 'The reviewed Phase 5A shared-tenant schema is required';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(required_tables) AS required(name)
    LEFT JOIN pg_class c ON c.relname = required.name
    LEFT JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.oid IS NULL OR n.oid IS NULL OR NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'A required Phase 2 relation is missing or has RLS disabled';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(required_tables) AS required(name)
    JOIN pg_class c ON c.relname = required.name
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE has_table_privilege('authenticated', c.oid, 'SELECT')
       OR has_table_privilege('authenticated', c.oid, 'INSERT')
       OR has_table_privilege('authenticated', c.oid, 'UPDATE')
       OR has_table_privilege('authenticated', c.oid, 'DELETE')
       OR has_table_privilege('anon', c.oid, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'A Phase 2 dashboard relation already has client privileges';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(required_tables) AS required(name)
    JOIN pg_class c ON c.relname = required.name
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_policy p ON p.polrelid = c.oid
  ) THEN
    RAISE EXCEPTION 'A Phase 2 dashboard relation already has an RLS policy';
  END IF;
  FOREACH policy_name IN ARRAY ARRAY[
    'phase5_admin_read_schools',
    'phase5_admin_read_students',
    'phase5_admin_read_teachers',
    'phase5_admin_read_exams',
    'phase5_admin_read_student_scores'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polname = policy_name) THEN
      RAISE EXCEPTION 'Policy % already exists', policy_name;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM public.firebase_migration_control
    WHERE key = 'phase5_admin_dashboard_read_version'
  ) THEN
    RAISE EXCEPTION 'Phase 5B admin dashboard read policies are already recorded';
  END IF;
END;
$admin_dashboard_read_preflight$;

CREATE POLICY phase5_admin_read_schools
  ON public.firebase_migration_schools
  FOR SELECT TO authenticated
  USING (firebase_migration_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));
CREATE POLICY phase5_admin_read_students
  ON public.firebase_migration_students
  FOR SELECT TO authenticated
  USING (firebase_migration_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));
CREATE POLICY phase5_admin_read_teachers
  ON public.firebase_migration_teachers
  FOR SELECT TO authenticated
  USING (firebase_migration_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));
CREATE POLICY phase5_admin_read_exams
  ON public.firebase_migration_exams
  FOR SELECT TO authenticated
  USING (firebase_migration_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));
CREATE POLICY phase5_admin_read_student_scores
  ON public.firebase_migration_student_scores
  FOR SELECT TO authenticated
  USING (firebase_migration_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));

GRANT SELECT ON TABLE
  public.firebase_migration_schools,
  public.firebase_migration_students,
  public.firebase_migration_teachers,
  public.firebase_migration_exams,
  public.firebase_migration_student_scores
TO authenticated;

INSERT INTO public.firebase_migration_control (key, value)
VALUES ('phase5_admin_dashboard_read_version', '1');

DO $admin_dashboard_read_postflight$
DECLARE
  granted_count integer;
  policy_count integer;
BEGIN
  SELECT count(*)::integer INTO granted_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN (
      'firebase_migration_schools',
      'firebase_migration_students',
      'firebase_migration_teachers',
      'firebase_migration_exams',
      'firebase_migration_student_scores'
    )
    AND has_table_privilege('authenticated', c.oid, 'SELECT')
    AND NOT has_table_privilege('authenticated', c.oid, 'INSERT')
    AND NOT has_table_privilege('authenticated', c.oid, 'UPDATE')
    AND NOT has_table_privilege('authenticated', c.oid, 'DELETE');
  SELECT count(*)::integer INTO policy_count
  FROM pg_policy
  WHERE polname IN (
    'phase5_admin_read_schools',
    'phase5_admin_read_students',
    'phase5_admin_read_teachers',
    'phase5_admin_read_exams',
    'phase5_admin_read_student_scores'
  );
  IF granted_count <> 5 OR policy_count <> 5 THEN
    RAISE EXCEPTION 'Phase 5B read-only dashboard policy postflight failed';
  END IF;
END;
$admin_dashboard_read_postflight$;

COMMIT;
