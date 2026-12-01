-- Phase 7: least-privilege attendance access for teachers and students.
-- Apply after migration/phase-6/rename-supabase-tables.sql.
BEGIN;

DO $attendance_role_access_preflight$
BEGIN
  IF to_regclass('public.edupriva_control') IS NULL OR
     to_regclass('public.edupriva_auth_user_map') IS NULL OR
     to_regclass('public.edupriva_user_tenant_memberships') IS NULL OR
     to_regclass('public.edupriva_schools') IS NULL OR
     to_regclass('public.edupriva_students') IS NULL OR
     to_regclass('public.edupriva_teachers') IS NULL OR
     to_regclass('public.edupriva_attendance') IS NULL OR
     to_regnamespace('edupriva_private') IS NULL OR
     to_regprocedure('edupriva_private.has_school_access(text,text,text[])') IS NULL THEN
    RAISE EXCEPTION 'Phase 6 clean-name schema is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase6_clean_schema_version' AND value = '1'
  ) THEN
    RAISE EXCEPTION 'Phase 6 schema rename is not recorded';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polrelid = 'public.edupriva_attendance'::regclass
      AND polname = 'tenant_member'
  ) THEN
    RAISE EXCEPTION 'Expected Phase 2 attendance membership policy is missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.edupriva_control
    WHERE key = 'phase7_attendance_role_access_version'
  ) OR to_regprocedure('public.edupriva_attendance_context(text,text)') IS NOT NULL
    OR to_regprocedure('public.edupriva_my_class_teacher_classes(text,text)') IS NOT NULL
    OR to_regprocedure('public.edupriva_my_attendance(text,text,text,text,integer)') IS NOT NULL
    OR to_regprocedure('edupriva_private.has_class_access(text,text,text)') IS NOT NULL
    OR to_regprocedure('edupriva_private.is_own_student(text,text,text,jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'Phase 7 attendance access is already installed';
  END IF;
END;
$attendance_role_access_preflight$;

CREATE FUNCTION edupriva_private.has_class_access(
  p_source_project text,
  p_school_id text,
  p_class text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p_class IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.edupriva_user_tenant_memberships AS membership
      JOIN public.edupriva_auth_user_map AS auth_map
        ON auth_map.auth_user_id = membership.auth_user_id
       AND auth_map.source_project = membership.source_project
      JOIN public.edupriva_schools AS school
        ON school.source_project = membership.source_project
       AND school.school_id = membership.school_id
      CROSS JOIN LATERAL pg_catalog.jsonb_each(
        CASE
          WHEN pg_catalog.jsonb_typeof(school.document -> 'classTeachers') = 'object'
          THEN school.document -> 'classTeachers'
          ELSE '{}'::jsonb
        END
      ) AS assignment(class_name, teacher_uid)
      WHERE membership.auth_user_id = (SELECT auth.uid())
        AND membership.source_project = p_source_project
        AND membership.school_id = p_school_id
        AND pg_catalog.lower(membership.role) IN ('teacher', 'class_teacher', 'class-teacher')
        AND assignment.class_name = p_class
        AND assignment.teacher_uid #>> '{}' = auth_map.firebase_uid
    );
$function$;

CREATE FUNCTION edupriva_private.is_own_student(
  p_source_project text,
  p_school_id text,
  p_firestore_id text,
  p_document jsonb
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.edupriva_user_tenant_memberships AS membership
    JOIN public.edupriva_auth_user_map AS auth_map
      ON auth_map.auth_user_id = membership.auth_user_id
     AND auth_map.source_project = membership.source_project
    WHERE membership.auth_user_id = (SELECT auth.uid())
      AND membership.source_project = p_source_project
      AND membership.school_id = p_school_id
      AND pg_catalog.lower(membership.role) = 'student'
      AND (
        p_firestore_id = auth_map.firebase_uid
        OR p_document ->> 'uid' = auth_map.firebase_uid
        OR (
          NULLIF(pg_catalog.btrim(p_document ->> 'email'), '') IS NOT NULL
          AND pg_catalog.lower(p_document ->> 'email') = pg_catalog.lower(auth_map.email)
        )
      )
  );
$function$;

REVOKE ALL ON FUNCTION edupriva_private.has_class_access(text, text, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION edupriva_private.is_own_student(text, text, text, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION edupriva_private.has_class_access(text, text, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION edupriva_private.is_own_student(text, text, text, jsonb)
  TO authenticated;

CREATE FUNCTION public.edupriva_attendance_context(
  p_source_project text,
  p_school_id text
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT pg_catalog.jsonb_build_object(
    'id', school.school_id,
    'name', COALESCE(school.document -> 'name', school.document -> 'schoolName', '""'::jsonb),
    'motto', COALESCE(school.document -> 'motto', '""'::jsonb),
    'address', COALESCE(school.document -> 'address', '""'::jsonb),
    'phone', COALESCE(school.document -> 'phone', '""'::jsonb),
    'email', COALESCE(school.document -> 'email', '""'::jsonb),
    'logoUrl', COALESCE(school.document -> 'logoUrl', '""'::jsonb),
    'stampUrl', COALESCE(school.document -> 'stampUrl', '""'::jsonb),
    'principalSignatureUrl', COALESCE(school.document -> 'principalSignatureUrl', '""'::jsonb),
    'currentTerm', school.document -> 'currentTerm',
    'academicYear', school.document -> 'academicYear',
    'termStart', school.document -> 'termStart',
    'currentTermEnd', school.document -> 'currentTermEnd',
    'useCustomClasses', school.document -> 'useCustomClasses',
    'customClasses', COALESCE(school.document -> 'customClasses', '[]'::jsonb)
  )
  FROM public.edupriva_schools AS school
  WHERE school.source_project = p_source_project
    AND school.school_id = p_school_id
    AND edupriva_private.has_school_access(p_source_project, p_school_id, NULL);
$function$;

CREATE FUNCTION public.edupriva_my_class_teacher_classes(
  p_source_project text,
  p_school_id text
)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(
    pg_catalog.array_agg(assignment.class_name ORDER BY assignment.class_name),
    ARRAY[]::text[]
  )
  FROM public.edupriva_user_tenant_memberships AS membership
  JOIN public.edupriva_auth_user_map AS auth_map
    ON auth_map.auth_user_id = membership.auth_user_id
   AND auth_map.source_project = membership.source_project
  JOIN public.edupriva_schools AS school
    ON school.source_project = membership.source_project
   AND school.school_id = membership.school_id
  CROSS JOIN LATERAL pg_catalog.jsonb_each(
    CASE
      WHEN pg_catalog.jsonb_typeof(school.document -> 'classTeachers') = 'object'
      THEN school.document -> 'classTeachers'
      ELSE '{}'::jsonb
    END
  ) AS assignment(class_name, teacher_uid)
  WHERE membership.auth_user_id = (SELECT auth.uid())
    AND membership.source_project = p_source_project
    AND membership.school_id = p_school_id
    AND pg_catalog.lower(membership.role) IN ('teacher', 'class_teacher', 'class-teacher')
    AND assignment.teacher_uid #>> '{}' = auth_map.firebase_uid;
$function$;

CREATE FUNCTION public.edupriva_my_attendance(
  p_source_project text,
  p_school_id text,
  p_from_date text DEFAULT NULL,
  p_to_date text DEFAULT NULL,
  p_limit integer DEFAULT 500
)
RETURNS TABLE(firestore_id text, school_id text, document jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  student_count integer;
  student_record public.edupriva_students%ROWTYPE;
  student_class text;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 2000 THEN
    RAISE EXCEPTION 'Attendance record limit must be between 1 and 2,000';
  END IF;

  SELECT pg_catalog.count(*)::integer
    INTO student_count
  FROM public.edupriva_students AS student
  WHERE student.source_project = p_source_project
    AND student.school_id = p_school_id
    AND edupriva_private.is_own_student(
      student.source_project, student.school_id, student.firestore_id, student.document
    );

  IF student_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one student record for this account';
  END IF;

  SELECT student.*
    INTO student_record
  FROM public.edupriva_students AS student
  WHERE student.source_project = p_source_project
    AND student.school_id = p_school_id
    AND edupriva_private.is_own_student(
      student.source_project, student.school_id, student.firestore_id, student.document
    )
  LIMIT 1;
  student_class := student_record.document ->> 'class';

  RETURN QUERY
  SELECT attendance.firestore_id,
         attendance.school_id,
         pg_catalog.jsonb_build_object(
           'schoolId', attendance.school_id,
           'class', attendance.document -> 'class',
           'level', attendance.document -> 'level',
           'date', attendance.document -> 'date',
           'session', attendance.document -> 'session',
           'entries', pg_catalog.jsonb_build_array(entry.value),
           'takenByName', attendance.document -> 'takenByName'
         )
  FROM public.edupriva_attendance AS attendance
  CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
    CASE
      WHEN pg_catalog.jsonb_typeof(attendance.document -> 'entries') = 'array'
      THEN attendance.document -> 'entries'
      ELSE '[]'::jsonb
    END
  ) AS entry(value)
  WHERE attendance.source_project = p_source_project
    AND attendance.school_id = p_school_id
    AND attendance.document ->> 'class' = student_class
    AND (p_from_date IS NULL OR attendance.document ->> 'date' >= p_from_date)
    AND (p_to_date IS NULL OR attendance.document ->> 'date' <= p_to_date)
    AND entry.value ->> 'studentId' = student_record.firestore_id
  ORDER BY attendance.document ->> 'date' DESC
  LIMIT p_limit;
END;
$function$;

REVOKE ALL ON FUNCTION public.edupriva_attendance_context(text, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.edupriva_my_class_teacher_classes(text, text)
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.edupriva_my_attendance(text, text, text, text, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.edupriva_attendance_context(text, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.edupriva_my_class_teacher_classes(text, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.edupriva_my_attendance(text, text, text, text, integer)
  TO authenticated;

DROP POLICY tenant_member ON public.edupriva_attendance;
CREATE POLICY phase7_attendance_admin_all
  ON public.edupriva_attendance
  FOR ALL TO authenticated
  USING (edupriva_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ))
  WITH CHECK (edupriva_private.has_school_access(
    source_project, school_id,
    ARRAY['admin', 'user', 'school_admin', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher']
  ));
CREATE POLICY phase7_attendance_teacher_read
  ON public.edupriva_attendance
  FOR SELECT TO authenticated
  USING (edupriva_private.has_class_access(
    source_project, school_id, document ->> 'class'
  ));
CREATE POLICY phase7_attendance_teacher_insert
  ON public.edupriva_attendance
  FOR INSERT TO authenticated
  WITH CHECK (edupriva_private.has_class_access(
    source_project, school_id, document ->> 'class'
  ));
CREATE POLICY phase7_attendance_teacher_update
  ON public.edupriva_attendance
  FOR UPDATE TO authenticated
  USING (edupriva_private.has_class_access(
    source_project, school_id, document ->> 'class'
  ))
  WITH CHECK (edupriva_private.has_class_access(
    source_project, school_id, document ->> 'class'
  ));

CREATE POLICY phase7_students_class_teacher_read
  ON public.edupriva_students
  FOR SELECT TO authenticated
  USING (edupriva_private.has_class_access(
    source_project, school_id, document ->> 'class'
  ));
CREATE POLICY phase7_students_self_read
  ON public.edupriva_students
  FOR SELECT TO authenticated
  USING (edupriva_private.is_own_student(
    source_project, school_id, firestore_id, document
  ));
CREATE POLICY phase7_teachers_self_read
  ON public.edupriva_teachers
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.edupriva_user_tenant_memberships AS membership
      JOIN public.edupriva_auth_user_map AS auth_map
        ON auth_map.auth_user_id = membership.auth_user_id
       AND auth_map.source_project = membership.source_project
      WHERE membership.auth_user_id = (SELECT auth.uid())
        AND membership.source_project = edupriva_teachers.source_project
        AND membership.school_id = edupriva_teachers.school_id
        AND pg_catalog.lower(membership.role) IN ('teacher', 'class_teacher', 'class-teacher')
        AND (
          edupriva_teachers.firestore_id = auth_map.firebase_uid
          OR edupriva_teachers.document ->> 'uid' = auth_map.firebase_uid
          OR pg_catalog.lower(edupriva_teachers.document ->> 'email') = pg_catalog.lower(auth_map.email)
        )
    )
  );

CREATE POLICY phase7_students_exams_read
  ON public.edupriva_exams
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.edupriva_students AS student
      WHERE student.source_project = edupriva_exams.source_project
        AND student.school_id = edupriva_exams.school_id
        AND edupriva_private.is_own_student(
          student.source_project, student.school_id, student.firestore_id, student.document
        )
        AND (
          (
            student.document ->> 'class' IS NOT NULL
            AND edupriva_exams.document ->> 'class' = student.document ->> 'class'
          )
          OR (
            student.document ->> 'level' IS NOT NULL
            AND edupriva_exams.document ->> 'level' = student.document ->> 'level'
          )
        )
    )
  );
CREATE POLICY phase7_students_scores_read
  ON public.edupriva_student_scores
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.edupriva_students AS student
      WHERE student.source_project = edupriva_student_scores.source_project
        AND student.school_id = edupriva_student_scores.school_id
        AND student.firestore_id = edupriva_student_scores.student_firestore_id
        AND edupriva_private.is_own_student(
          student.source_project, student.school_id, student.firestore_id, student.document
        )
    )
  );
CREATE POLICY phase7_students_balances_read
  ON public.edupriva_student_balances
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.edupriva_students AS student
      WHERE student.source_project = edupriva_student_balances.source_project
        AND student.school_id = edupriva_student_balances.school_id
        AND student.firestore_id = edupriva_student_balances.student_firestore_id
        AND edupriva_private.is_own_student(
          student.source_project, student.school_id, student.firestore_id, student.document
        )
    )
  );

GRANT SELECT ON TABLE public.edupriva_student_balances TO authenticated;

INSERT INTO public.edupriva_control (key, value)
VALUES ('phase7_attendance_role_access_version', '1');

COMMIT;
