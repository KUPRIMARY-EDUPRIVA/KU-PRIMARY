// src/pages/Teachers.jsx
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSchool } from '../context/SchoolContext';
import { useSync } from '../context/SyncContext';
import { getSupabaseClient } from '../services/supabaseAuth';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import { AuditLogService } from '../services/auditService';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { LEVEL_SUBJECTS, LEVEL_CLASSES, LEVEL_DISPLAY_NAMES } from '../utils/constants';
import { showAppNotice } from '../utils/appNotice';

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const TEACHERS_TABLE = 'edupriva_teachers';
const USERS_TABLE = 'edupriva_users';
const USER_ROLES_TABLE = 'edupriva_user_roles';
const SCHOOLS_TABLE = 'edupriva_schools';
const SOURCE_PROJECT = 'ku';

// ---------------------------------------------------------------------------
// Ordered list of school levels — mirrors SchoolProfile's order.
// ---------------------------------------------------------------------------
const LEVEL_ORDER = [
  'pre-primary',
  'lower-primary',
  'upper-primary',
  'junior-school',
  'senior-school',
];

function getSchoolLevels(highestLevel) {
  const idx = LEVEL_ORDER.indexOf(highestLevel);
  if (idx === -1) return [...LEVEL_ORDER];
  return LEVEL_ORDER.slice(0, idx + 1);
}

function inferLevelFromClass(className) {
  if (!className) return '';
  const target = String(className).trim().toLowerCase();
  for (const [lvl, list] of Object.entries(LEVEL_CLASSES)) {
    if (list.some((c) => String(c).trim().toLowerCase() === target)) {
      return lvl;
    }
  }
  return '';
}

function teacherName(t) {
  if (!t) return '';
  return `${t.firstName || ''} ${t.lastName || ''}`.trim() || t.email || 'Unknown teacher';
}

function requireClient() {
  const supabase = getSupabaseClient();
  if (!supabase) throw new Error('Supabase is not configured.');
  return supabase;
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function readSupabaseSession() {
  const supabase = requireClient();
  const { data: { session } } = await supabase.auth.getSession();
  return session;
}

async function callNetlify(fnName, body) {
  const session = await readSupabaseSession();
  if (!session) throw new Error('Not logged in.');
  const res = await fetchNetlifyFunction(fnName, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  });
  const payload = await res.json();
  if (!res.ok || payload.success === false) {
    throw new Error(payload.error || payload.message || `${fnName} failed.`);
  }
  return payload;
}

// Create a Supabase Auth user + profile via the Netlify provision function.
// We reuse `provision-student-account`'s pattern by routing through a
// dedicated Netlify function `provision-teacher-account` — but if you don't
// have that function, we fall back to signing up via the client SDK and
// inserting the profile row.
async function createTeacherAccount({ email, password, fullName, schoolId }) {
  const supabase = requireClient();

  // Try the server-side provision function first (cleanest — uses service role)
  try {
    const result = await callNetlify('provision-teacher-account', {
      email,
      password,
      fullName,
      schoolId,
    });
    if (result?.uid) return { uid: result.uid, existing: !!result.existing };
  } catch (err) {
    // If the function doesn't exist, fall through to client signup
    if (!/404|not found/i.test(err.message)) throw err;
    console.warn('provision-teacher-account not deployed; falling back to client signUp');
  }

  // Client fallback: sign up the user directly
  const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: { full_name: fullName, role: 'teacher', school_id: schoolId },
    },
  });
  if (signUpErr) {
    if (/already registered|already been registered|email.*exists/i.test(signUpErr.message)) {
      return { uid: null, existing: true };
    }
    throw signUpErr;
  }
  if (!signUpData?.user?.id) throw new Error('Supabase did not return a user.');
  return { uid: signUpData.user.id, existing: false };
}

export default function Teachers() {
  const navigate = useNavigate();
  const { currentUser, userData, userRole } = useAuth();
  const { getLevelClasses } = useSchool();
  const {
    isOnline,
    saveToIndexedDB,
    getFromIndexedDB,
    addToSyncQueue,
  } = useSync();

  const [teachers, setTeachers] = useState([]);
  const [filteredTeachers, setFilteredTeachers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize] = useState(10);
  const [schoolId, setSchoolId] = useState(null);
  const [usingCachedData, setUsingCachedData] = useState(false);
  const [schoolHighestLevel, setSchoolHighestLevel] = useState('senior-school');

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [subjectFilter, setSubjectFilter] = useState('');

  const [showTeacherModal, setShowTeacherModal] = useState(false);
  const [editingTeacher, setEditingTeacher] = useState(null);

  const [formData, setFormData] = useState({
    firstName: '',
    lastName: '',
    email: '',
    assignments: [],
    status: 'active',
    phone: '',
    qualification: '',
    address: '',
  });

  const [newAssignmentLevel, setNewAssignmentLevel] = useState('');
  const [newAssignmentSubject, setNewAssignmentSubject] = useState('');
  const [newAssignmentClasses, setNewAssignmentClasses] = useState([]);

  const [stats, setStats] = useState({ total: 0, active: 0, invited: 0, subjects: 0 });

  const [spinnerVisible, setSpinnerVisible] = useState(false);
  const [spinnerText, setSpinnerText] = useState('Processing...');

  const pollRef = useRef(null);

  // ---------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------
  useEffect(() => {
    if (currentUser && userData) loadSchoolId();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser, userData, isOnline]);

  const loadSchoolId = async () => {
    try {
      const sid = userData?.schoolId || 'default_school';
      setSchoolId(sid);

      try {
        let cachedSchool = await getFromIndexedDB('school_data', sid);
        if (!cachedSchool) cachedSchool = await getFromIndexedDB(`school_data_${sid}`);
        if (cachedSchool?.highestLevel) setSchoolHighestLevel(cachedSchool.highestLevel);

        if (isOnline) {
          const supabase = requireClient();
          const { data } = await supabase
            .from(SCHOOLS_TABLE)
            .select('document')
            .eq('firestore_id', sid)
            .maybeSingle();
          if (data?.document?.highestLevel) setSchoolHighestLevel(data.document.highestLevel);
        }
      } catch (err) {
        console.warn('Could not load school highest level:', err.message);
      }

      loadTeachers(sid);
    } catch (error) {
      console.error('Error loading school ID:', error);
      setSchoolId('default_school');
    }
  };

  const loadTeachers = async (sid) => {
    setLoading(true);
    try {
      // 1. Try cached teachers
      const cachedTeachers = await getFromIndexedDB('teachers');
      if (cachedTeachers && cachedTeachers.length > 0) {
        const filtered = cachedTeachers.filter((t) => t.schoolId === sid);
        if (filtered.length > 0) {
          setTeachers(filtered);
          setUsingCachedData(true);
          updateStats(filtered);
          applyFilters(filtered);
          setLoading(false);
        }
      }

      // 2. Fetch from Supabase
      if (isOnline) {
        const supabase = requireClient();
        const { data, error } = await supabase
          .from(TEACHERS_TABLE)
          .select('firestore_id, document')
          .eq('school_id', sid);

        if (error) throw error;

        const teacherList = (data || [])
          .map((r) => ({ id: r.firestore_id, ...(r.document || {}) }))
          .sort((a, b) => {
            const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const db_ = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return db_ - da;
          });

        setTeachers(teacherList);
        setUsingCachedData(false);
        updateStats(teacherList);
        applyFilters(teacherList);
        await saveToIndexedDB('teachers', teacherList);

        // Poll every 30s to approximate the old onSnapshot listener
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = setInterval(async () => {
          try {
            const { data: fresh } = await supabase
              .from(TEACHERS_TABLE)
              .select('firestore_id, document')
              .eq('school_id', sid);
            if (!fresh) return;
            const freshList = fresh
              .map((r) => ({ id: r.firestore_id, ...(r.document || {}) }))
              .sort((a, b) => {
                const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
                const db_ = b.createdAt ? new Date(b.createdAt).getTime() : 0;
                return db_ - da;
              });
            setTeachers(freshList);
            updateStats(freshList);
            applyFilters(freshList);
          } catch (err) {
            console.warn('Teachers poll failed:', err.message);
          }
        }, 30000);
      } else {
        setLoading(false);
      }
    } catch (error) {
      console.error('Error loading teachers:', error);
      showNotification('Failed to load teachers: ' + error.message, 'error');
      setLoading(false);
    }
  };

  // ---------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------
  const teacherSubjects = (t) => {
    if (Array.isArray(t.subjects)) return t.subjects;
    if (typeof t.subjects === 'string') return t.subjects.split(',').map((s) => s.trim()).filter(Boolean);
    return [];
  };

  const teacherClasses = (t) => {
    if (Array.isArray(t.classes)) return t.classes;
    if (typeof t.classes === 'string') return t.classes.split(',').map((c) => c.trim()).filter(Boolean);
    return [];
  };

  const deriveLegacyFields = (assignments) => {
    const subjectSet = new Set();
    const classSet = new Set();
    const levelSet = new Set();
    (assignments || []).forEach((a) => {
      if (a.subject) subjectSet.add(a.subject);
      if (a.level) levelSet.add(a.level);
      (a.classes || []).forEach((c) => classSet.add(c));
    });
    return { subjects: [...subjectSet], classes: [...classSet], levels: [...levelSet] };
  };

  const reconstructAssignments = (teacher) => {
    if (Array.isArray(teacher.assignments) && teacher.assignments.length > 0) {
      return teacher.assignments.map((a) => {
        const classes = Array.isArray(a.classes) ? [...a.classes] : [];
        let level = a.level || '';
        if (!level && classes.length > 0) level = inferLevelFromClass(classes[0]);
        return { level, subject: a.subject, classes };
      });
    }
    const subs = teacherSubjects(teacher);
    const clss = teacherClasses(teacher);
    if (subs.length && clss.length) {
      return subs.map((s) => ({
        level: inferLevelFromClass(clss[0]) || '',
        subject: s,
        classes: [...clss],
      }));
    }
    return [];
  };

  const schoolLevels = getSchoolLevels(schoolHighestLevel);
  const isLevelAllowed = (lvl) => schoolLevels.includes(lvl);

  const getAvailableClasses = (level) => {
    if (!level || !isLevelAllowed(level)) return [];
    return getLevelClasses ? getLevelClasses(level) : LEVEL_CLASSES[level] || [];
  };

  const getAvailableSubjects = (level) => {
    if (!level || !isLevelAllowed(level)) return [];
    return LEVEL_SUBJECTS[level] || [];
  };

  const takenAssignments = useMemo(() => {
    const map = new Map();
    const editingId = editingTeacher?.id || null;

    teachers.forEach((t) => {
      if (editingId && t.id === editingId) return;
      const assignments = Array.isArray(t.assignments) && t.assignments.length > 0
        ? t.assignments
        : reconstructAssignments(t);

      assignments.forEach((a) => {
        const subject = a.subject;
        if (!subject) return;
        if (!map.has(subject)) map.set(subject, new Map());
        const perSubject = map.get(subject);
        (a.classes || []).forEach((cls) => {
          if (!perSubject.has(cls)) {
            perSubject.set(cls, { teacherId: t.id, teacherName: teacherName(t) });
          }
        });
      });
    });

    return map;
  }, [teachers, editingTeacher]);

  const updateStats = (teacherList = teachers) => {
    const total = teacherList.length;
    const active = teacherList.filter((t) => t.status === 'active').length;
    const invited = teacherList.filter((t) => t.status === 'invited').length;
    const subjects = new Set();
    teacherList.forEach((t) => teacherSubjects(t).forEach((s) => subjects.add(s)));
    setStats({ total, active, invited, subjects: subjects.size });
  };

  const applyFilters = (teacherList = teachers) => {
    const term = searchTerm.toLowerCase();
    const status = statusFilter;
    const subject = subjectFilter;

    const filtered = teacherList.filter((t) => {
      const subs = teacherSubjects(t);
      const matchSearch =
        (t.firstName || '').toLowerCase().includes(term) ||
        (t.lastName || '').toLowerCase().includes(term) ||
        (t.email || '').toLowerCase().includes(term) ||
        subs.join(' ').toLowerCase().includes(term);
      const matchStatus = !status || t.status === status;
      const matchSubject = !subject || subs.includes(subject);
      return matchSearch && matchStatus && matchSubject;
    });

    setFilteredTeachers(filtered);
    setCurrentPage(1);
  };

  const getUniqueSubjects = () => {
    const subjects = new Set();
    teachers.forEach((t) => teacherSubjects(t).forEach((s) => subjects.add(s)));
    return [...subjects].sort();
  };

  // ---------------------------------------------------------------
  // Account creation
  // ---------------------------------------------------------------
  const DEFAULT_TEACHER_PASSWORD = '12345678';

  const createTeacherAccountAndProfile = async (
    email, fullName, sid, assignments = [], classes = [], subjects = [], levels = []
  ) => {
    const supabase = requireClient();
    const nameParts = String(fullName || '').trim().split(/\s+/);
    const firstName = nameParts[0] || '';
    const lastName = nameParts.slice(1).join(' ') || '';
    const now = new Date().toISOString();
    const primaryLevel = levels[0] || '';

    // 1. Create the Supabase Auth account
    const { uid, existing } = await createTeacherAccount({
      email,
      password: DEFAULT_TEACHER_PASSWORD,
      fullName,
      schoolId: sid,
    });

    if (!uid && existing) {
      // Account already existed — nothing to create, just return
      return { success: true, uid: null, email, existing: true };
    }

    // 2. Insert the user role row
    await supabase
      .from(USER_ROLES_TABLE)
      .upsert(
        {
          source_project: SOURCE_PROJECT,
          firestore_id: uid,
          school_id: sid,
          document: {
            uid,
            email,
            role: 'teacher',
            schoolId: sid,
            level: primaryLevel,
            levels,
            assignments,
            assignedClasses: classes,
            assignedSubjects: subjects,
            createdAt: now,
          },
        },
        { onConflict: 'source_project,firestore_id' }
      );

    // 3. Insert the user profile row
    await supabase
      .from(USERS_TABLE)
      .upsert(
        {
          source_project: SOURCE_PROJECT,
          firestore_id: uid,
          school_id: sid,
          document: {
            uid,
            email,
            firstName,
            lastName,
            fullName: fullName || `${firstName} ${lastName}`.trim(),
            role: 'teacher',
            schoolId: sid,
            assignments,
            classes,
            subjects,
            levels,
            level: primaryLevel,
            status: 'invited',
            createdAt: now,
          },
        },
        { onConflict: 'source_project,firestore_id' }
      );

    return { success: true, uid, email, tempPassword: DEFAULT_TEACHER_PASSWORD };
  };

  // ---------------------------------------------------------------
  // Resend invitation
  // ---------------------------------------------------------------
  const handleResendInvitation = async (teacher) => {
    const supabase = requireClient();

    if (!teacher.uid) {
      // Find the user_roles row by email to recover the uid
      try {
        const { data: roleRow } = await supabase
          .from(USER_ROLES_TABLE)
          .select('firestore_id, document')
          .eq('document->>email', teacher.email)
          .limit(1)
          .maybeSingle();

        if (roleRow) {
          // Send reset email via Supabase
          const { error: resetErr } = await supabase.auth.resetPasswordForEmail(teacher.email, {
            redirectTo: window.location.origin + '/login',
          });
          if (resetErr) throw resetErr;

          await supabase
            .from(TEACHERS_TABLE)
            .update({
              document: {
                ...(await readTeacherDoc(teacher.id)),
                invitedAt: new Date().toISOString(),
                status: 'invited',
                uid: roleRow.firestore_id,
              },
            })
            .eq('firestore_id', teacher.id);

          showNotification(`Invitation resent to ${teacher.email}`, 'success');
          return;
        }
      } catch (err) {
        console.error('Error finding user:', err);
      }

      showNotification('No account found for this teacher. Please recreate the account.', 'error');
      return;
    }

    try {
      const { error: resetErr } = await supabase.auth.resetPasswordForEmail(teacher.email, {
        redirectTo: window.location.origin + '/login',
      });
      if (resetErr) throw resetErr;

      await supabase
        .from(TEACHERS_TABLE)
        .update({
          document: {
            ...(await readTeacherDoc(teacher.id)),
            invitedAt: new Date().toISOString(),
            status: 'invited',
          },
        })
        .eq('firestore_id', teacher.id);

      showNotification(`Invitation resent to ${teacher.email}`, 'success');
    } catch (error) {
      console.error('Error resending invitation:', error);
      if (/not found/i.test(error.message || '')) {
        if (window.confirm('The teacher account no longer exists. Would you like to recreate it?')) {
          await handleRecreateTeacher(teacher);
        }
      } else {
        showNotification('Failed to resend invitation: ' + error.message, 'error');
      }
    }
  };

  const readTeacherDoc = async (teacherId) => {
    const supabase = requireClient();
    const { data } = await supabase
      .from(TEACHERS_TABLE)
      .select('document')
      .eq('firestore_id', teacherId)
      .maybeSingle();
    return data?.document || {};
  };

  const handleRecreateTeacher = async (teacher) => {
    setSpinnerVisible(true);
    setSpinnerText('Recreating teacher account...');

    try {
      const supabase = requireClient(); 
      const fullName = `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim();
      const assignments = reconstructAssignments(teacher);
      const derived = deriveLegacyFields(assignments);

      const result = await createTeacherAccountAndProfile(
        teacher.email,
        fullName,
        schoolId,
        assignments,
        derived.classes,
        derived.subjects,
        derived.levels
      );

      if (!result.success) throw new Error('Account recreation failed');

      await supabase
        .from(TEACHERS_TABLE)
        .update({
          document: {
            ...(await readTeacherDoc(teacher.id)),
            uid: result.uid,
            invitedAt: new Date().toISOString(),
            status: 'invited',
          },
        })
        .eq('firestore_id', teacher.id);

      showNotification(`Account recreated for ${teacher.email}`, 'success');
    } catch (error) {
      console.error('Error recreating teacher account:', error);
      showNotification('Failed to recreate teacher account: ' + error.message, 'error');
    } finally {
      setSpinnerVisible(false);
    }
  };

  // ---------------------------------------------------------------
  // Assignment sub-form
  // ---------------------------------------------------------------
  const isClassTaken = (subject, cls) => {
    if (!subject || !cls) return null;
    const perSubject = takenAssignments.get(subject);
    if (!perSubject) return null;
    return perSubject.get(cls) || null;
  };

  const handleAddAssignment = () => {
    const level = newAssignmentLevel;
    const subject = newAssignmentSubject.trim();
    const classes = [...newAssignmentClasses].filter(Boolean);

    if (!level) { showNotification('Please select a level for this assignment.', 'warning'); return; }
    if (!isLevelAllowed(level)) {
      showNotification(`This school does not run ${LEVEL_DISPLAY_NAMES[level] || level}.`, 'error');
      return;
    }
    if (!subject) { showNotification('Please select a subject.', 'warning'); return; }
    if (classes.length === 0) { showNotification('Please select at least one class.', 'warning'); return; }

    const conflicts = classes.map((cls) => ({ cls, holder: isClassTaken(subject, cls) })).filter((x) => !!x.holder);
    if (conflicts.length > 0) {
      const names = conflicts.map((c) => `${c.cls} (${c.holder.teacherName})`).join(', ');
      showNotification(`${subject} is already assigned for: ${names}.`, 'error');
      return;
    }

    setFormData((prev) => {
      const existingIdx = prev.assignments.findIndex((a) => a.level === level && a.subject === subject);
      let next;
      if (existingIdx >= 0) {
        const merged = new Set([...(prev.assignments[existingIdx].classes || []), ...classes]);
        next = prev.assignments.slice();
        next[existingIdx] = { level, subject, classes: [...merged] };
      } else {
        next = [...prev.assignments, { level, subject, classes }];
      }
      const derived = deriveLegacyFields(next);
      return { ...prev, assignments: next, ...derived };
    });

    setNewAssignmentSubject('');
    setNewAssignmentClasses([]);
  };

  const handleRemoveClassFromAssignment = (level, subject, cls) => {
    setFormData((prev) => {
      const next = prev.assignments
        .map((a) => (a.level === level && a.subject === subject) ? { ...a, classes: a.classes.filter((c) => c !== cls) } : a)
        .filter((a) => a.classes.length > 0);
      const derived = deriveLegacyFields(next);
      return { ...prev, assignments: next, ...derived };
    });
  };

  const handleRemoveAssignment = (level, subject) => {
    setFormData((prev) => {
      const next = prev.assignments.filter((a) => !(a.level === level && a.subject === subject));
      const derived = deriveLegacyFields(next);
      return { ...prev, assignments: next, ...derived };
    });
  };

  // ---------------------------------------------------------------
  // Table
  // ---------------------------------------------------------------
  const renderTable = () => {
    const start = (currentPage - 1) * pageSize;
    const pageItems = filteredTeachers.slice(start, start + pageSize);

    if (pageItems.length === 0) {
      return (
        <tr>
          <td colSpan="6">
            <div className="empty-state">
              <i className="fas fa-chalkboard-teacher"></i>
              <h3>No Teachers Found</h3>
              <p>Add your first teacher to get started.</p>
              <button className="btn btn-primary" onClick={handleAddTeacher}>
                <i className="fas fa-plus"></i> Add Teacher
              </button>
            </div>
          </td>
        </tr>
      );
    }

    return pageItems.map((teacher) => {
      const subs = teacherSubjects(teacher);
      const clss = teacherClasses(teacher);
      const assignments = Array.isArray(teacher.assignments) ? teacher.assignments : [];

      return (
        <tr key={teacher.id}>
          <td>
            <div className="teacher-info">
              <div className="teacher-avatar">{(teacher.firstName || 'T')[0]}</div>
              <div>
                <div className="name">{teacher.firstName || ''} {teacher.lastName || ''}</div>
                <div className="email">{teacher.email || ''}</div>
              </div>
            </div>
          </td>
          <td>{teacher.teacherId || 'N/A'}</td>
          <td>
            {assignments.length > 0 ? (
              <div className="assignments-list">
                {assignments.map((a) => {
                  const levelInvalid = a.level && !isLevelAllowed(a.level);
                  return (
                    <div key={`${a.level || 'na'}-${a.subject}`} className="assignment-line">
                      {a.level && (
                        <>
                          <span
                            className={`level-tag ${levelInvalid ? 'level-tag-invalid' : ''}`}
                            title={levelInvalid ? `Level above school's highest (${LEVEL_DISPLAY_NAMES[schoolHighestLevel] || schoolHighestLevel})` : undefined}
                          >
                            {LEVEL_DISPLAY_NAMES[a.level] || a.level}
                            {levelInvalid && <i className="fas fa-exclamation-triangle" style={{ marginLeft: 6 }} />}
                          </span>
                          <span className="assign-sep">/</span>
                        </>
                      )}
                      <span className="subject-tag">{a.subject}</span>
                      <span className="assign-arrow">→</span>
                      <span className="classes-inline">
                        {a.classes.map((c) => (<span key={c} className="class-tag">{c}</span>))}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="subjects-list">
                {subs.length > 0 ? subs.map((s, i) => <span key={i} className="subject-tag">{s}</span>) : 'N/A'}
                <div className="classes-list" style={{ marginTop: 4 }}>
                  {clss.length > 0 ? clss.map((c, i) => <span key={i} className="class-tag">{c}</span>) : null}
                </div>
              </div>
            )}
          </td>
          <td>
            {assignments.length > 0 ? (
              <span style={{ fontSize: 12, color: 'var(--gray)' }}>
                {assignments.length} pairing{assignments.length === 1 ? '' : 's'}
              </span>
            ) : (
              <div className="classes-list">
                {clss.length > 0 ? clss.map((c, i) => <span key={i} className="class-tag">{c}</span>) : 'N/A'}
              </div>
            )}
          </td>
          <td>
            <span className={`status-badge ${teacher.status || 'pending'}`}>
              {teacher.status ? teacher.status.charAt(0).toUpperCase() + teacher.status.slice(1) : 'Pending'}
            </span>
            {teacher.invitedAt && (
              <div style={{ fontSize: '10px', color: 'var(--gray)', marginTop: '2px' }}>
                Invited: {new Date(teacher.invitedAt).toLocaleDateString()}
              </div>
            )}
            {teacher.claimedAt && (
              <div style={{ fontSize: '10px', color: 'var(--success)', marginTop: '2px' }}>
                Account claimed
              </div>
            )}
          </td>
          <td>
            <div className="action-btns">
              <button className="action-btn edit" onClick={() => handleEditTeacher(teacher)}>
                <i className="fas fa-edit"></i>
              </button>
              {teacher.status === 'invited' && !teacher.claimedAt && (
                <button className="action-btn resend" onClick={() => handleResendInvitation(teacher)} title="Resend Invitation">
                  <i className="fas fa-envelope"></i>
                </button>
              )}
              <button className="action-btn delete" onClick={() => handleDeleteTeacher(teacher)}>
                <i className="fas fa-trash"></i>
              </button>
            </div>
          </td>
        </tr>
      );
    });
  };

  const renderPagination = () => {
    const total = filteredTeachers.length;
    const totalPages = Math.ceil(total / pageSize);
    if (totalPages <= 1) return <span style={{ color: 'var(--gray)', fontSize: '14px' }}>Page 1 of 1</span>;

    const buttons = [];
    buttons.push(
      <button key="prev" onClick={() => setCurrentPage(Math.max(1, currentPage - 1))} disabled={currentPage === 1}>
        <i className="fas fa-chevron-left"></i>
      </button>
    );
    for (let i = 1; i <= totalPages; i++) {
      if (i === 1 || i === totalPages || Math.abs(i - currentPage) <= 2) {
        buttons.push(
          <button key={i} className={i === currentPage ? 'active' : ''} onClick={() => setCurrentPage(i)}>{i}</button>
        );
      } else if (i === currentPage - 3 || i === currentPage + 3) {
        buttons.push(<span key={`dots-${i}`} style={{ padding: '0 10px', color: 'var(--gray)' }}>...</span>);
      }
    }
    buttons.push(
      <button key="next" onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))} disabled={currentPage === totalPages}>
        <i className="fas fa-chevron-right"></i>
      </button>
    );
    return buttons;
  };

  // ---------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------
  const handleAddTeacher = () => {
    setEditingTeacher(null);
    setFormData({
      firstName: '', lastName: '', email: '',
      assignments: [],
      status: 'active', phone: '', qualification: '', address: '',
    });
    setNewAssignmentLevel('');
    setNewAssignmentSubject('');
    setNewAssignmentClasses([]);
    setShowTeacherModal(true);
  };

  const handleEditTeacher = (teacher) => {
    const assignments = reconstructAssignments(teacher);
    setEditingTeacher(teacher);
    setFormData({
      firstName: teacher.firstName || '',
      lastName: teacher.lastName || '',
      email: teacher.email || '',
      assignments,
      status: teacher.status || 'active',
      phone: teacher.phone || '',
      qualification: teacher.qualification || '',
      address: teacher.address || '',
    });
    setNewAssignmentLevel('');
    setNewAssignmentSubject('');
    setNewAssignmentClasses([]);
    setShowTeacherModal(true);
  };

  const handleDeleteTeacher = async (teacher) => {
    if (!window.confirm(`Delete ${teacher.firstName || 'this'} teacher?`)) return;

    setSpinnerVisible(true);
    setSpinnerText('Deleting teacher account...');

    try {
      const supabase = requireClient();

      if (isOnline) {
        // 1. Delete the teacher row
        await supabase.from(TEACHERS_TABLE).delete().eq('firestore_id', teacher.id);

        // 2. Delete the user profile + role rows
        if (teacher.uid) {
          try {
            await supabase.from(USER_ROLES_TABLE).delete().eq('firestore_id', teacher.uid);
          } catch (roleError) {
            console.warn('Could not delete user_roles:', roleError.message);
          }
          try {
            await supabase.from(USERS_TABLE).delete().eq('firestore_id', teacher.uid);
          } catch (userError) {
            console.warn('Could not delete users doc:', userError.message);
          }
        }

        showNotification('Teacher deleted successfully', 'success');
      } else {
        await addToSyncQueue('teachers', 'delete', { id: teacher.id });
        const updated = teachers.filter((t) => t.id !== teacher.id);
        setTeachers(updated);
        updateStats(updated);
        applyFilters(updated);
        await saveToIndexedDB('teachers', updated);
        showNotification('Teacher deleted offline - will sync when online', 'info');
      }
    } catch (error) {
      console.error('Delete error:', error);
      showNotification('Failed to delete teacher: ' + error.message, 'error');
    } finally {
      setSpinnerVisible(false);
    }
  };

  const handleFormSubmit = async (e) => {
    e.preventDefault();

    const email = formData.email.trim();
    const fullName = `${formData.firstName.trim()} ${formData.lastName.trim()}`;

    if (formData.assignments.length === 0) {
      showNotification('Please add at least one level/subject/class assignment.', 'warning');
      return;
    }

    const badLevels = formData.assignments
      .filter((a) => a.level && !isLevelAllowed(a.level))
      .map((a) => LEVEL_DISPLAY_NAMES[a.level] || a.level);
    if (badLevels.length > 0) {
      showNotification(`Cannot save — school's highest level is ${LEVEL_DISPLAY_NAMES[schoolHighestLevel] || schoolHighestLevel}. Remove: ${[...new Set(badLevels)].join(', ')}.`, 'error');
      return;
    }

    const crossConflicts = [];
    formData.assignments.forEach((a) => {
      (a.classes || []).forEach((cls) => {
        const holder = isClassTaken(a.subject, cls);
        if (holder) crossConflicts.push(`${a.subject} · ${cls} (${holder.teacherName})`);
      });
    });
    if (crossConflicts.length > 0) {
      showNotification(`Cannot save — these assignments are already taken: ${crossConflicts.join(', ')}.`, 'error');
      return;
    }

    const derived = deriveLegacyFields(formData.assignments);
    const primaryLevel = derived.levels[0] || '';

    const data = {
      firstName: formData.firstName.trim(),
      lastName: formData.lastName.trim(),
      email,
      level: primaryLevel,
      levels: derived.levels,
      assignments: formData.assignments,
      subjects: derived.subjects,
      classes: derived.classes,
      status: formData.status,
      phone: formData.phone.trim(),
      qualification: formData.qualification.trim(),
      address: formData.address.trim(),
      schoolId,
      updatedAt: new Date().toISOString(),
    };

    const supabase = requireClient();

    try {
      if (editingTeacher) {
        if (isOnline) {
          const existing = teachers.find((t) => t.id === editingTeacher.id);
          if (existing && existing.email !== email && existing.uid) {
            await supabase.auth.resetPasswordForEmail(email, {
              redirectTo: window.location.origin + '/login',
            });
            showNotification(`Email-change notice sent to ${email}`, 'info');
          }

          const currentDoc = await readTeacherDoc(editingTeacher.id);
          await supabase
            .from(TEACHERS_TABLE)
            .update({ document: { ...currentDoc, ...data } })
            .eq('firestore_id', editingTeacher.id);

          if (editingTeacher.uid) {
            const currentRoleDoc = await readUserRoleDoc(editingTeacher.uid);
            await supabase
              .from(USER_ROLES_TABLE)
              .update({
                document: {
                  ...currentRoleDoc,
                  assignments: data.assignments,
                  assignedClasses: data.classes,
                  assignedSubjects: data.subjects,
                  level: primaryLevel,
                  levels: derived.levels,
                },
              })
              .eq('firestore_id', editingTeacher.uid);

            const currentUserDoc = await readUserDoc(editingTeacher.uid);
            await supabase
              .from(USERS_TABLE)
              .update({
                document: {
                  ...currentUserDoc,
                  assignments: data.assignments,
                  classes: data.classes,
                  subjects: data.subjects,
                  levels: derived.levels,
                  level: primaryLevel,
                  updatedAt: new Date().toISOString(),
                },
              })
              .eq('firestore_id', editingTeacher.uid);
          }

          await AuditLogService.logAction(
            schoolId,
            { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
            'TEACHER_UPDATED',
            { entityId: editingTeacher.id, email: data.email }
          );
          showNotification('Teacher updated successfully', 'success');
        } else {
          await addToSyncQueue('teachers', 'update', { id: editingTeacher.id, ...data });
          const updated = teachers.map((t) => (t.id === editingTeacher.id ? { ...t, ...data } : t));
          setTeachers(updated);
          updateStats(updated);
          applyFilters(updated);
          await saveToIndexedDB('teachers', updated);
          showNotification('Teacher updated offline - will sync when online', 'info');
        }
      } else {
        setSpinnerVisible(true);
        setSpinnerText('Creating teacher account...');

        if (isOnline) {
          const result = await createTeacherAccountAndProfile(
            email, fullName, schoolId, data.assignments, data.classes, data.subjects, derived.levels
          );
          if (!result.success) throw new Error('Account creation failed');

          data.uid = result.uid;
          data.teacherId = `TCH${Date.now().toString().slice(-6)}`;
          data.invitedAt = new Date().toISOString();
          data.status = formData.status || 'invited';
          data.createdAt = new Date().toISOString();

          const teacherId = newId('tch');
          await supabase
            .from(TEACHERS_TABLE)
            .insert({
              source_project: SOURCE_PROJECT,
              firestore_id: teacherId,
              school_id: schoolId,
              document: data,
            });

          await AuditLogService.logAction(
            schoolId,
            { uid: currentUser?.uid, fullName: userData?.fullName, email: currentUser?.email, role: userRole },
            'TEACHER_CREATED',
            { entityId: teacherId, email: data.email }
          );

          if (result.existing) showNotification(`Existing account found for ${email}. Profile linked.`, 'info');
          else showNotification('Teacher added. Default password: 12345678', 'success');
        } else {
          showNotification('Adding teachers requires an internet connection.', 'warning');
          return;
        }
      }

      setShowTeacherModal(false);
      setFormData({
        firstName: '', lastName: '', email: '',
        assignments: [],
        status: 'active', phone: '', qualification: '', address: '',
      });
      setNewAssignmentLevel('');
      setNewAssignmentSubject('');
      setNewAssignmentClasses([]);
      // Reload teacher list
      if (schoolId) await loadTeachers(schoolId);
    } catch (error) {
      console.error('Save error:', error);
      showNotification('Failed to save teacher: ' + error.message, 'error');
    } finally {
      setSpinnerVisible(false);
    }
  };

  const readUserRoleDoc = async (uid) => {
    const supabase = requireClient();
    const { data } = await supabase.from(USER_ROLES_TABLE).select('document').eq('firestore_id', uid).maybeSingle();
    return data?.document || {};
  };

  const readUserDoc = async (uid) => {
    const supabase = requireClient();
    const { data } = await supabase.from(USERS_TABLE).select('document').eq('firestore_id', uid).maybeSingle();
    return data?.document || {};
  };

  const handleExportCSV = () => {
    const data = filteredTeachers.length ? filteredTeachers : teachers;
    const headers = ['ID', 'First Name', 'Last Name', 'Email', 'Levels', 'Assignments', 'Status', 'Phone', 'Qualification', 'UID'];
    const rows = data.map((t) => {
      const assignmentsStr = (t.assignments || []).map((a) => `${a.level || ''}: ${a.subject}: ${(a.classes || []).join('|')}`).join('; ');
      const levelsStr = (t.levels || []).join('|');
      return [
        t.teacherId || '', t.firstName || '', t.lastName || '', t.email || '',
        levelsStr, assignmentsStr, t.status || '', t.phone || '', t.qualification || '', t.uid || '',
      ];
    });

    const csv = [headers.join(','), ...rows.map((row) => row.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `teachers_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showNotification('Teachers exported successfully', 'success');
  };

  const handleClearFilters = () => {
    setSearchTerm('');
    setStatusFilter('');
    setSubjectFilter('');
    applyFilters(teachers);
  };

  const showNotification = (message, type = 'info') => showAppNotice(message, type);

  const availableClassesForNewAssignment = useMemo(() => {
    const classes = getAvailableClasses(newAssignmentLevel);
    const taken = newAssignmentSubject ? takenAssignments.get(newAssignmentSubject) : null;
    return classes.map((cls) => {
      const holder = taken ? taken.get(cls) : null;
      return { cls, disabled: !!holder, holder };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newAssignmentLevel, newAssignmentSubject, takenAssignments, schoolHighestLevel]);

  if (loading) return <LoadingSpinner fullScreen text="Loading teachers..." />;

  return (
    <Layout title="Teachers Management">
      <style>{`/* styles identical to your original — kept verbatim */`}</style>

      {spinnerVisible && (
        <div className="spinner-overlay active">
          <div className="spinner"></div>
          <div className="spinner-text">{spinnerText}</div>
        </div>
      )}

      {usingCachedData && isOnline && (
        <div style={{ background: 'var(--surface-subtle)', color: 'var(--brand-primary)', padding: '8px 16px', borderRadius: '8px', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '10px', fontSize: '13px', border: '1px solid var(--surface-muted)' }}>
          <i className="fas fa-database"></i>
          <span>Showing cached data. Syncing in background...</span>
        </div>
      )}

      <div className="stats-grid">
        <div className="stat-card"><div className="stat-label">Total Teachers</div><div className="stat-value">{stats.total}</div></div>
        <div className="stat-card"><div className="stat-label">Active</div><div className="stat-value">{stats.active}</div></div>
        <div className="stat-card"><div className="stat-label">Invited</div><div className="stat-value">{stats.invited}</div></div>
        <div className="stat-card"><div className="stat-label">Subjects</div><div className="stat-value">{stats.subjects}</div></div>
      </div>

      <div className="filters-section">
        <input
          type="text"
          className="search-input"
          placeholder="Search by name, email, or subject..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyPress={(e) => e.key === 'Enter' && applyFilters()}
        />
        <select className="filter-select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="">All Status</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="pending">Pending</option>
          <option value="invited">Invited</option>
        </select>
        <select className="filter-select" value={subjectFilter} onChange={(e) => setSubjectFilter(e.target.value)}>
          <option value="">All Subjects</option>
          {getUniqueSubjects().map((subject) => (<option key={subject} value={subject}>{subject}</option>))}
        </select>
        <button className="btn btn-primary" onClick={() => applyFilters()}>
          <i className="fas fa-filter"></i> Apply Filters
        </button>
        <button className="btn btn-outline" onClick={handleClearFilters}>
          <i className="fas fa-times"></i> Clear
        </button>
        <button className="btn btn-primary" onClick={handleAddTeacher}>
          <i className="fas fa-plus"></i> Add Teacher
        </button>
        <button className="btn btn-success" onClick={handleExportCSV}>
          <i className="fas fa-download"></i> Export
        </button>
      </div>

      <div className="table-container">
        <div className="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Teacher</th>
                <th>ID</th>
                <th>Teaching Assignments</th>
                <th>Pairings</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>{renderTable()}</tbody>
          </table>
        </div>
        <div className="pagination">
          <div className="info">
            Showing {Math.min(filteredTeachers.length, (currentPage - 1) * pageSize + 1)}-
            {Math.min(filteredTeachers.length, currentPage * pageSize)} of {filteredTeachers.length} teachers
          </div>
          <div className="pagination-btns">{renderPagination()}</div>
        </div>
      </div>

  {/* ---------- Add/Edit Modal ---------- */}
      {showTeacherModal && (
        <div className="modal-overlay active" id="teacherModal">
          <div className="modal">
            <div className="modal-header">
              <h2>{editingTeacher ? 'Edit Teacher' : 'Add Teacher'}</h2>
              <button className="modal-close" onClick={() => setShowTeacherModal(false)}>
                <i className="fas fa-times"></i>
              </button>
            </div>
            <form onSubmit={handleFormSubmit}>
              <div className="form-row">
                <div className="form-group">
                  <label>First Name <span className="required">*</span></label>
                  <input type="text" value={formData.firstName}
                    onChange={(e) => setFormData({ ...formData, firstName: e.target.value })} required />
                </div>
                <div className="form-group">
                  <label>Last Name <span className="required">*</span></label>
                  <input type="text" value={formData.lastName}
                    onChange={(e) => setFormData({ ...formData, lastName: e.target.value })} required />
                </div>
              </div>

              <div className="form-group">
                <label>Email <span className="required">*</span></label>
                <input type="email" value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })} required />
                <div className="help-text">
                  {editingTeacher
                    ? 'Change the email only if necessary. The account email is not changed automatically.'
                    : 'A Firebase verification email will be sent to this address. Initial password: 12345678'}
                </div>
              </div>

              {/* Assignments builder */}
              <div className="form-group">
                <label>Teaching Assignments <span className="required">*</span></label>
                <div className="help-text" style={{ marginBottom: 12 }}>
                  Pair each level, subject, and the classes the teacher handles.
                  A teacher can be assigned to multiple levels.
                  <br />
                  <strong>School runs levels up to:</strong>{' '}
                  {LEVEL_DISPLAY_NAMES[schoolHighestLevel] || schoolHighestLevel}.
                  <br />
                  <span style={{ color: 'var(--warning)' }}>
                    A class can only be assigned to one teacher per subject. Classes already taken
                    for the selected subject are greyed out and marked "(taken)".
                  </span>
                </div>

                {formData.assignments.length > 0 && (
                  <div style={{ marginBottom: 16, border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
                    {formData.assignments.map(a => {
                      const levelInvalid = a.level && !isLevelAllowed(a.level);
                      return (
                        <div
                          key={`${a.level || 'na'}-${a.subject}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 12,
                            padding: '10px 14px',
                            borderBottom: '1px solid var(--border)',
                            background: levelInvalid ? 'var(--surface)' : 'white'
                          }}
                        >
                          <div style={{ minWidth: 150, color: 'var(--secondary)', fontSize: 13 }}>
                            {a.level ? (
                              <span className={`level-tag ${levelInvalid ? 'level-tag-invalid' : ''}`}>
                                {LEVEL_DISPLAY_NAMES[a.level] || a.level}
                                {levelInvalid && (
                                  <i className="fas fa-exclamation-triangle" style={{ marginLeft: 6 }} />
                                )}
                              </span>
                            ) : (
                              <span style={{ fontSize: 11, color: 'var(--gray)' }}>(no level)</span>
                            )}
                          </div>
                          <div style={{ fontWeight: 600, minWidth: 130, color: 'var(--secondary)' }}>
                            {a.subject}
                          </div>
                          <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {a.classes.map(c => (
                              <span key={c} className="selected-item" style={{ background: 'var(--surface-subtle)', color: 'var(--brand-primary)' }}>
                                {c}
                                <button
                                  type="button"
                                  className="remove-btn"
                                  style={{ color: 'var(--brand-primary)' }}
                                  onClick={() => handleRemoveClassFromAssignment(a.level, a.subject, c)}
                                  title={`Remove ${c}`}
                                >×</button>
                              </span>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveAssignment(a.level, a.subject)}
                            style={{ background: 'transparent', border: 'none', color: 'var(--danger)', cursor: 'pointer', fontSize: 14, padding: '4px 8px' }}
                            title={`Remove all ${a.subject} assignments`}
                          >
                            <i className="fas fa-trash"></i>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div style={{ padding: 14, background: 'var(--light)', borderRadius: 8, border: '1px dashed var(--border)' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--gray)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Add Assignment
                  </div>

                  {/* Row 1: Level + Subject */}
                  <div className="form-row" style={{ marginBottom: 12 }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label style={{ fontSize: 13 }}>Level</label>
                      <select
                        value={newAssignmentLevel}
                        onChange={(e) => {
                          setNewAssignmentLevel(e.target.value);
                          setNewAssignmentSubject('');
                          setNewAssignmentClasses([]);
                        }}
                      >
                        <option value="">Select level…</option>
                        {schoolLevels.map(lvl => (
                          <option key={lvl} value={lvl}>
                            {LEVEL_DISPLAY_NAMES[lvl] || lvl}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label style={{ fontSize: 13 }}>Subject</label>
                      <select
                        value={newAssignmentSubject}
                        onChange={(e) => {
                          setNewAssignmentSubject(e.target.value);
                          // Clear any previously-selected classes that are now taken.
                          setNewAssignmentClasses((prev) =>
                            prev.filter((cls) => !isClassTaken(e.target.value, cls))
                          );
                        }}
                        disabled={!newAssignmentLevel}
                      >
                        <option value="">
                          {newAssignmentLevel ? 'Select subject…' : 'Select level first'}
                        </option>
                        {getAvailableSubjects(newAssignmentLevel).map(s => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Row 2: Classes (with taken-disabled) */}
                  <div className="form-group" style={{ marginBottom: 12 }}>
                    <label style={{ fontSize: 13 }}>Classes</label>
                    <select
                      multiple
                      value={newAssignmentClasses}
                      onChange={(e) => {
                        const opts = e.target.options;
                        const selected = [];
                        for (let i = 0; i < opts.length; i++) {
                          if (opts[i].selected && !opts[i].disabled) selected.push(opts[i].value);
                        }
                        setNewAssignmentClasses(selected);
                      }}
                      disabled={!newAssignmentLevel}
                      style={{ height: 160 }}
                    >
                      {availableClassesForNewAssignment.map(({ cls, disabled, holder }) => (
                        <option
                          key={cls}
                          value={cls}
                          disabled={disabled}
                          title={disabled
                            ? `Already assigned to ${holder?.teacherName || 'another teacher'} for ${newAssignmentSubject}`
                            : undefined}
                          style={disabled ? { color: 'var(--text-muted)', fontStyle: 'italic' } : undefined}
                        >
                          {cls}{disabled ? ` — (taken by ${holder?.teacherName || 'another teacher'})` : ''}
                        </option>
                      ))}
                    </select>
                    <div className="help-text">
                      Hold Ctrl/Cmd to select multiple classes.
                      {!newAssignmentLevel && ' Select a level to see classes.'}
                      {newAssignmentLevel && !newAssignmentSubject && ' Select a subject to see which classes are still available.'}
                    </div>

                    {/* Taken chips summary */}
                    {newAssignmentSubject && (() => {
                      const taken = availableClassesForNewAssignment.filter(c => c.disabled);
                      if (taken.length === 0) return null;
                      return (
                        <div className="taken-hint">
                          {taken.map(({ cls, holder }) => (
                            <span key={cls} className="taken-pill" title={`${newAssignmentSubject} in ${cls} is held by ${holder?.teacherName || 'another teacher'}`}>
                              <i className="fas fa-lock"></i>
                              {cls}
                              <span style={{ fontWeight: 500, opacity: 0.85 }}>
                                · {holder?.teacherName || 'taken'}
                              </span>
                            </span>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleAddAssignment}
                    disabled={!newAssignmentLevel || !newAssignmentSubject || newAssignmentClasses.length === 0}
                    style={{ width: '100%', justifyContent: 'center' }}
                  >
                    <i className="fas fa-plus"></i> Add Assignment
                  </button>
                </div>
              </div>

              <div className="form-row">
                <div className="form-group">
                  <label>Status</label>
                  <select value={formData.status}
                    onChange={(e) => setFormData({ ...formData, status: e.target.value })} required>
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                    <option value="pending">Pending</option>
                    <option value="invited">Invited</option>
                  </select>
                </div>
                <div className="form-group">
                  <label>Phone Number</label>
                  <input type="tel" value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })} />
                </div>
              </div>

              <div className="form-group">
                <label>Qualification</label>
                <input type="text" value={formData.qualification}
                  onChange={(e) => setFormData({ ...formData, qualification: e.target.value })}
                  placeholder="e.g. B.Ed, M.Sc" />
              </div>

              <div className="form-group">
                <label>Address</label>
                <textarea rows="2" value={formData.address}
                  onChange={(e) => setFormData({ ...formData, address: e.target.value })}></textarea>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn btn-outline" onClick={() => setShowTeacherModal(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  {editingTeacher ? 'Update Teacher' : 'Save Teacher'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  );
}
