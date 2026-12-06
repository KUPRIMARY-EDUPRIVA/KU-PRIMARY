// src/pages/Transfer.jsx
import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { getSupabaseClient } from '../services/supabaseAuth';

import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { getCachedStudentRoster, saveStudentRoster } from '../services/studentRosterService';

// ============================================================
// SUPABASE TABLES
// ============================================================
const TRANSFERS_TABLE = 'edupriva_student_transfers';
const PACKAGES_TABLE = 'edupriva_transfer_packages';
const STUDENTS_TABLE = 'edupriva_students';
const SCORES_TABLE = 'edupriva_student_scores';
const NOTIFICATIONS_TABLE = 'edupriva_notifications';
const SCHOOLS_TABLE = 'edupriva_schools';
const SOURCE_PROJECT = 'ku';

// ============================================================
// TRANSFER CONSTANTS
// ============================================================

const TRANSFER_STATUS = {
  PENDING: 'pending',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  DECLINED: 'declined'
};

const TRANSFER_STAGES = {
  INITIATED: 'initiated',
  RELEASE_REQUESTED: 'release_requested',
  RELEASED: 'released',
  DATA_TRANSFERRED: 'data_transferred',
  ADMITTED: 'admitted',
  COMPLETED: 'completed'
};

// ============================================================
// Helpers
// ============================================================
function flattenRow(row) {
  return { id: row.firestore_id, ...(row.document || {}) };
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function insertDoc(supabase, table, schoolId, id, document) {
  const { error } = await supabase.from(table).upsert(
    {
      source_project: SOURCE_PROJECT,
      firestore_id: id,
      school_id: schoolId || 'global',
      document,
    },
    { onConflict: 'source_project,firestore_id' }
  );
  if (error) throw error;
}

async function updateDoc(supabase, table, id, patch) {
  const { data: existing, error: readErr } = await supabase
    .from(table)
    .select('document')
    .eq('firestore_id', id)
    .maybeSingle();
  if (readErr) throw readErr;
  if (!existing) throw new Error(`${table} row ${id} not found.`);

  const merged = { ...(existing.document || {}), ...patch };
  const { error } = await supabase
    .from(table)
    .update({ document: merged })
    .eq('firestore_id', id);
  if (error) throw error;
  return merged;
}

// ============================================================
// MAIN COMPONENT
// ============================================================

export default function Transfer() {
  const { currentUser, userData } = useAuth();
  const { isOnline } = useSync();

  // General state
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [activeTab, setActiveTab] = useState('new');

  const [transfers, setTransfers] = useState([]);
  const [incomingTransfers, setIncomingTransfers] = useState([]);
  const [outgoingTransfers, setOutgoingTransfers] = useState([]);

  // School search
  const [schoolSearch, setSchoolSearch] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searchingSchools, setSearchingSchools] = useState(false);
  const [selectedSchool, setSelectedSchool] = useState(null);

  const schoolSearchTimeout = useRef(null);

  // New transfer form
  const [admissionNumber, setAdmissionNumber] = useState('');
  const [studentName, setStudentName] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const [transferNotes, setTransferNotes] = useState('');

  // Modals
  const [showDeclineModal, setShowDeclineModal] = useState(false);
  const [selectedTransfer, setSelectedTransfer] = useState(null);
  const [declineReason, setDeclineReason] = useState('');

  const [showReleaseModal, setShowReleaseModal] = useState(false);
  const [releaseTransfer, setReleaseTransfer] = useState(null);
  const [releaseStudent, setReleaseStudent] = useState(null);
  const [releaseSearching, setReleaseSearching] = useState(false);

  // ============================================================
  // LOAD TRANSFERS (replaces onSnapshot with polling)
  // ============================================================
  useEffect(() => {
    if (!currentUser || !userData?.schoolId) {
      setLoading(false);
      return;
    }

    const schoolId = userData.schoolId;

    const loadTransfers = async () => {
      try {
        const supabase = getSupabaseClient();
        if (!supabase) throw new Error('Supabase is not configured.');

        // Postgres replaces Firestore's `array-contains` with `?|` (jsonb key exists)
        // or `@>` (jsonb array contains). We use the containment operator to match
        // whether `document.schools` contains the school ID as an array element.
        const { data, error } = await supabase
          .from(TRANSFERS_TABLE)
          .select('firestore_id, document')
          .filter('document->schools', 'cs', JSON.stringify([schoolId]));

        if (error) throw error;

        const list = (data || [])
          .map(flattenRow)
          .sort((a, b) => {
            const dateA = new Date(a.createdAt || 0).getTime();
            const dateB = new Date(b.createdAt || 0).getTime();
            return dateB - dateA;
          });

        setTransfers(list);

        const incoming = list.filter(
          (t) =>
            t.receivingSchoolId === schoolId &&
            t.status !== TRANSFER_STATUS.COMPLETED &&
            t.status !== TRANSFER_STATUS.DECLINED
        );

        const outgoing = list.filter(
          (t) =>
            t.releasingSchoolId === schoolId &&
            t.status !== TRANSFER_STATUS.COMPLETED &&
            t.status !== TRANSFER_STATUS.DECLINED
        );

        setIncomingTransfers(incoming);
        setOutgoingTransfers(outgoing);
        setLoading(false);
      } catch (err) {
        console.error('Error loading transfers:', err);
        setLoading(false);
      }
    };

    loadTransfers();

    // Optional: poll every 30s to approximate onSnapshot
    const pollTimer = setInterval(loadTransfers, 30000);
    return () => clearInterval(pollTimer);
  }, [currentUser, userData]);

  // ============================================================
  // SCHOOL LIVE SEARCH
  // ============================================================
  useEffect(() => {
    clearTimeout(schoolSearchTimeout.current);

    if (schoolSearch.trim().length < 2) {
      setSearchResults([]);
      setSearchingSchools(false);
      return;
    }

    setSearchingSchools(true);

    schoolSearchTimeout.current = setTimeout(async () => {
      try {
        const supabase = getSupabaseClient();
        if (!supabase) throw new Error('Supabase is not configured.');

        const term = schoolSearch.trim();

        // PostgREST supports case-insensitive prefix matching via ilike with `%`.
        // Firestore used name >= term AND name <= term+\uf8ff — ilike replicates
        // the "starts with" behavior.
        const { data, error } = await supabase
          .from(SCHOOLS_TABLE)
          .select('firestore_id, document')
          .ilike('document->>name', `${term}%`)
          .neq('firestore_id', userData?.schoolId || '')
          .limit(10);

        if (error) throw error;

        setSearchResults((data || []).map(flattenRow));
      } catch (err) {
        console.error('School search error:', err);
        setSearchResults([]);
      } finally {
        setSearchingSchools(false);
      }
    }, 300);

    return () => clearTimeout(schoolSearchTimeout.current);
  }, [schoolSearch, userData?.schoolId]);

  // ============================================================
  // SELECT SCHOOL / RESET
  // ============================================================
  const handleSchoolSelect = (school) => {
    setSelectedSchool(school);
    setSchoolSearch(school.name || school.schoolName || '');
    setSearchResults([]);
  };

  const resetTransferForm = () => {
    setSchoolSearch('');
    setSelectedSchool(null);
    setAdmissionNumber('');
    setStudentName('');
    setTransferReason('');
    setTransferNotes('');
    setSearchResults([]);
  };

  // ============================================================
  // INITIATE TRANSFER REQUEST
  // ============================================================
  const handleInitiateTransfer = async () => {
    if (!isOnline) {
      alert('You must be online to initiate a transfer request.');
      return;
    }
    if (!selectedSchool) { alert('Please select the previous school.'); return; }
    if (!admissionNumber.trim()) { alert('Please enter the student admission number.'); return; }
    if (!transferReason) { alert('Please select a reason for the transfer.'); return; }
    if (!userData?.schoolId) { alert('Your school account is not properly configured.'); return; }

    setProcessing(true);

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      const currentSchoolId = userData.schoolId;

      // Prevent duplicate active requests
      const { data: existing, error: existErr } = await supabase
        .from(TRANSFERS_TABLE)
        .select('document')
        .eq('document->>receivingSchoolId', currentSchoolId)
        .eq('document->>releasingSchoolId', selectedSchool.id)
        .eq('document->>admissionNumber', admissionNumber.trim());
      if (existErr) throw existErr;

      const activeDuplicate = (existing || []).some((row) => {
        const data = row.document || {};
        return (
          data.status !== TRANSFER_STATUS.COMPLETED &&
          data.status !== TRANSFER_STATUS.DECLINED
        );
      });

      if (activeDuplicate) {
        alert('There is already an active transfer request for this admission number.');
        setProcessing(false);
        return;
      }

      const now = new Date().toISOString();
      const transferId = newId('trf');

      const transferData = {
        admissionNumber: admissionNumber.trim(),
        requestedStudentName: studentName.trim(),
        releasingSchoolId: selectedSchool.id,
        releasingSchoolName: selectedSchool.name || selectedSchool.schoolName,
        receivingSchoolId: currentSchoolId,
        receivingSchoolName: userData.schoolName || 'Receiving School',
        schools: [selectedSchool.id, currentSchoolId],
        status: TRANSFER_STATUS.PENDING,
        stage: TRANSFER_STAGES.RELEASE_REQUESTED,
        reason: transferReason,
        notes: transferNotes.trim(),
        initiatedBy: currentUser.uid,
        initiatedByUser:
          currentUser.displayName || currentUser.email || 'School Administrator',
        createdAt: now,
        updatedAt: now,
        history: [
          {
            stage: TRANSFER_STAGES.INITIATED,
            status: TRANSFER_STATUS.PENDING,
            timestamp: now,
            note: `Transfer request initiated by ${
              currentUser.displayName || currentUser.email || 'school administrator'
            }`,
            user: currentUser.uid,
          },
        ],
      };

      await insertDoc(supabase, TRANSFERS_TABLE, currentSchoolId, transferId, transferData);

      // Notification to releasing school
      await insertDoc(
        supabase,
        NOTIFICATIONS_TABLE,
        selectedSchool.id,
        newId('notif'),
        {
          schoolId: selectedSchool.id,
          type: 'transfer_request',
          title: 'New Student Transfer Request',
          message: `A transfer request has been received for admission number ${admissionNumber.trim()} from ${userData.schoolName || 'another school'}.`,
          transferId,
          read: false,
          createdAt: now,
          link: '/transfer',
        }
      );

      alert(
        'Transfer request sent successfully. The previous school must verify and release the student.'
      );
      resetTransferForm();
      setActiveTab('outgoing');
    } catch (error) {
      console.error('Error initiating transfer:', error);
      alert('Failed to initiate transfer: ' + (error.message || 'Unknown error'));
    } finally {
      setProcessing(false);
    }
  };

  // ============================================================
  // RELEASE FLOW
  // ============================================================
  const openReleaseModal = (transfer) => {
    setReleaseTransfer(transfer);
    setReleaseStudent(null);
    setReleaseSearching(false);
    setShowReleaseModal(true);
  };

  const verifyStudentForRelease = async () => {
    if (!releaseTransfer) return;
    if (!releaseTransfer.admissionNumber) {
      alert('No admission number was supplied in this transfer request.');
      return;
    }

    setReleaseSearching(true);
    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      const { data, error } = await supabase
        .from(STUDENTS_TABLE)
        .select('firestore_id, document')
        .eq('school_id', userData.schoolId)
        .eq('document->>studentId', releaseTransfer.admissionNumber)
        .limit(1);
      if (error) throw error;

      if (!data || data.length === 0) {
        alert(
          `No student with admission number "${releaseTransfer.admissionNumber}" was found in your school.`
        );
        setReleaseStudent(null);
        return;
      }

      setReleaseStudent(flattenRow(data[0]));
    } catch (error) {
      console.error('Student verification error:', error);
      alert('Unable to verify student: ' + (error.message || 'Unknown error'));
    } finally {
      setReleaseSearching(false);
    }
  };

  const handleReleaseStudent = async () => {
    if (!releaseTransfer || !releaseStudent) {
      alert('Please verify the student before releasing.');
      return;
    }
    if (!isOnline) {
      alert('You must be online to release a student.');
      return;
    }

    const confirmed = window.confirm(
      `Release ${releaseStudent.firstName} ${releaseStudent.lastName}?\n\n` +
        `Admission Number: ${releaseStudent.studentId}\n\n` +
        `The student's academic information will be securely packaged for the receiving school.`
    );
    if (!confirmed) return;

    setProcessing(true);

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      // Fetch the student's scores
      const { data: scoreRows, error: scoreErr } = await supabase
        .from(SCORES_TABLE)
        .select('firestore_id, document')
        .eq('school_id', userData.schoolId)
        .eq('document->>studentId', releaseStudent.id);
      if (scoreErr) throw scoreErr;

      const scores = (scoreRows || []).map(flattenRow);
      const now = new Date().toISOString();

      const transferPackage = {
        transferId: releaseTransfer.id,
        student: { id: releaseStudent.id, ...releaseStudent },
        scores,
        releasingSchoolId: releaseTransfer.releasingSchoolId,
        releasingSchoolName: releaseTransfer.releasingSchoolName,
        receivingSchoolId: releaseTransfer.receivingSchoolId,
        receivingSchoolName: releaseTransfer.receivingSchoolName,
        transferredAt: now,
      };

      // 1. Create the package
      await insertDoc(
        supabase,
        PACKAGES_TABLE,
        releaseTransfer.releasingSchoolId,
        releaseTransfer.id,
        transferPackage
      );

      // 2. Update the transfer
      const updatedTransfer = await updateDoc(
        supabase,
        TRANSFERS_TABLE,
        releaseTransfer.id,
        {
          status: TRANSFER_STATUS.IN_PROGRESS,
          stage: TRANSFER_STAGES.DATA_TRANSFERRED,
          verifiedStudentId: releaseStudent.id,
          verifiedStudentName:
            `${releaseStudent.firstName || ''} ${releaseStudent.lastName || ''}`.trim(),
          releasedAt: now,
          releasedBy: currentUser.uid,
          releasedByUser:
            currentUser.displayName || currentUser.email || 'School Administrator',
          updatedAt: now,
        }
      );
      // Manually append history (array-union semantics)
      await updateDoc(supabase, TRANSFERS_TABLE, releaseTransfer.id, {
        history: [
          ...(updatedTransfer.history || []),
          {
            stage: TRANSFER_STAGES.DATA_TRANSFERRED,
            status: TRANSFER_STATUS.IN_PROGRESS,
            timestamp: now,
            note: `Student verified and academic data released by ${
              currentUser.displayName || currentUser.email || 'school administrator'
            }`,
            user: currentUser.uid,
          },
        ],
      });

      // 3. Mark student as transferred
      await updateDoc(supabase, STUDENTS_TABLE, releaseStudent.id, {
        transferStatus: 'released',
        activeTransferId: releaseTransfer.id,
        transferReleasedAt: now,
        updatedAt: now,
      });

      // 4. Refresh roster cache
      const cachedRoster = await getCachedStudentRoster(userData.schoolId);
      if (cachedRoster) {
        await saveStudentRoster(
          userData.schoolId,
          cachedRoster.map((student) =>
            student.id === releaseStudent.id
              ? {
                  ...student,
                  transferStatus: 'released',
                  activeTransferId: releaseTransfer.id,
                  transferReleasedAt: now,
                }
              : student
          )
        );
      }

      // 5. Notify the receiving school
      await insertDoc(
        supabase,
        NOTIFICATIONS_TABLE,
        releaseTransfer.receivingSchoolId,
        newId('notif'),
        {
          schoolId: releaseTransfer.receivingSchoolId,
          type: 'transfer_data_ready',
          title: 'Student Transfer Ready',
          message: `Transfer data for ${releaseStudent.firstName} ${releaseStudent.lastName} is ready for admission.`,
          transferId: releaseTransfer.id,
          read: false,
          createdAt: now,
          link: '/transfer',
        }
      );

      setShowReleaseModal(false);
      setReleaseTransfer(null);
      setReleaseStudent(null);
      alert(
        'Student verified and released successfully. The receiving school can now admit the student.'
      );
    } catch (error) {
      console.error('Error releasing student:', error);
      alert('Failed to release student: ' + (error.message || 'Unknown error'));
    } finally {
      setProcessing(false);
    }
  };

  // ============================================================
  // ADMIT STUDENT (receiving school)
  // ============================================================
  const handleAdmitStudent = async (transfer) => {
    if (!isOnline) {
      alert('You must be online to admit a transferred student.');
      return;
    }

    const confirmed = window.confirm(
      `Admit ${
        transfer.verifiedStudentName || transfer.requestedStudentName || transfer.admissionNumber
      }?\n\nThe student will be created in your school's student records.`
    );
    if (!confirmed) return;

    setProcessing(true);

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      // 1. Load the package
      const { data: pkgRow, error: pkgErr } = await supabase
        .from(PACKAGES_TABLE)
        .select('document')
        .eq('firestore_id', transfer.id)
        .maybeSingle();
      if (pkgErr) throw pkgErr;
      if (!pkgRow) {
        alert(
          'Transfer data could not be found. The previous school may not have released the student yet.'
        );
        return;
      }

      const transferPackage = pkgRow.document || {};
      const originalStudent = transferPackage.student;
      if (!originalStudent) {
        alert('Transfer package does not contain student information.');
        return;
      }

      // 2. Duplicate check
      const { data: dupes, error: dupErr } = await supabase
        .from(STUDENTS_TABLE)
        .select('firestore_id')
        .eq('school_id', userData.schoolId)
        .eq('document->>studentId', transfer.admissionNumber)
        .limit(1);
      if (dupErr) throw dupErr;
      if (dupes && dupes.length > 0) {
        alert('A student with this admission number already exists in your school.');
        return;
      }

      const now = new Date().toISOString();
      const newStudentId = newId('stu');

      const newStudentData = {
        firstName: originalStudent.firstName || '',
        lastName: originalStudent.lastName || '',
        otherNames: originalStudent.otherNames || '',
        studentId: originalStudent.studentId || transfer.admissionNumber,
        email: originalStudent.email || '',
        phone: originalStudent.phone || '',
        level: originalStudent.level || '',
        class: originalStudent.class || '',
        admissionYear: new Date().getFullYear().toString(),
        schoolId: userData.schoolId,
        schoolName: userData.schoolName || '',
        transferId: transfer.id,
        transferredFrom: transfer.releasingSchoolId,
        transferredFromName: transfer.releasingSchoolName,
        transferredAt: now,
        transferAdmissionDate: now,
        isTransferredStudent: true,
        transferStatus: 'completed',
        createdAt: now,
        updatedAt: now,
      };

      await insertDoc(
        supabase,
        STUDENTS_TABLE,
        userData.schoolId,
        newStudentId,
        newStudentData
      );

      // 3. Copy scores
      const scores = transferPackage.scores || [];
      for (const score of scores) {
        const newScoreId = newId('score');
        const { id: _oldId, ...scoreDoc } = score;
        await insertDoc(
          supabase,
          SCORES_TABLE,
          userData.schoolId,
          newScoreId,
          {
            ...scoreDoc,
            studentId: newStudentId,
            schoolId: userData.schoolId,
            transferredFrom: transfer.releasingSchoolId,
            transferId: transfer.id,
            transferredAt: now,
          }
        );
      }

      // 4. Update the transfer
      const updatedTransfer = await updateDoc(supabase, TRANSFERS_TABLE, transfer.id, {
        status: TRANSFER_STATUS.COMPLETED,
        stage: TRANSFER_STAGES.COMPLETED,
        admittedAt: now,
        admittedBy: currentUser.uid,
        admittedByUser:
          currentUser.displayName || currentUser.email || 'School Administrator',
        newStudentId,
        updatedAt: now,
      });
      await updateDoc(supabase, TRANSFERS_TABLE, transfer.id, {
        history: [
          ...(updatedTransfer.history || []),
          {
            stage: TRANSFER_STAGES.COMPLETED,
            status: TRANSFER_STATUS.COMPLETED,
            timestamp: now,
            note: `Student admitted by ${
              currentUser.displayName || currentUser.email || 'school administrator'
            }`,
            user: currentUser.uid,
          },
        ],
      });

      // 5. Refresh roster cache
      const cachedRoster = await getCachedStudentRoster(userData.schoolId);
      if (cachedRoster) {
        await saveStudentRoster(userData.schoolId, [
          ...cachedRoster.filter((student) => student.id !== newStudentId),
          { id: newStudentId, ...newStudentData },
        ]);
      }

      // 6. Delete the package
      await supabase.from(PACKAGES_TABLE).delete().eq('firestore_id', transfer.id);

      // 7. Notify the releasing school
      await insertDoc(
        supabase,
        NOTIFICATIONS_TABLE,
        transfer.releasingSchoolId,
        newId('notif'),
        {
          schoolId: transfer.releasingSchoolId,
          type: 'transfer_completed',
          title: 'Student Transfer Completed',
          message: `${
            transfer.verifiedStudentName ||
            transfer.requestedStudentName ||
            transfer.admissionNumber
          } has been admitted by ${transfer.receivingSchoolName}.`,
          transferId: transfer.id,
          read: false,
          createdAt: now,
          link: '/transfer',
        }
      );

      alert('Student admitted successfully. Academic records have been transferred.');
    } catch (error) {
      console.error('Error admitting student:', error);
      alert('Failed to admit student: ' + (error.message || 'Unknown error'));
    } finally {
      setProcessing(false);
    }
  };

  // ============================================================
  // DECLINE TRANSFER
  // ============================================================
  const handleDeclineTransfer = async () => {
    if (!selectedTransfer) return;
    if (!declineReason.trim()) {
      alert('Please provide a reason for declining the transfer.');
      return;
    }

    setProcessing(true);

    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      const now = new Date().toISOString();

      const updated = await updateDoc(supabase, TRANSFERS_TABLE, selectedTransfer.id, {
        status: TRANSFER_STATUS.DECLINED,
        stage: selectedTransfer.stage,
        declinedAt: now,
        declinedBy: currentUser.uid,
        declinedByUser:
          currentUser.displayName || currentUser.email || 'School Administrator',
        declineReason: declineReason.trim(),
        updatedAt: now,
      });
      await updateDoc(supabase, TRANSFERS_TABLE, selectedTransfer.id, {
        history: [
          ...(updated.history || []),
          {
            stage: selectedTransfer.stage,
            status: TRANSFER_STATUS.DECLINED,
            timestamp: now,
            note: `Transfer declined: ${declineReason.trim()}`,
            user: currentUser.uid,
          },
        ],
      });

      await insertDoc(
        supabase,
        NOTIFICATIONS_TABLE,
        selectedTransfer.receivingSchoolId,
        newId('notif'),
        {
          schoolId: selectedTransfer.receivingSchoolId,
          type: 'transfer_declined',
          title: 'Transfer Request Declined',
          message:
            `Transfer request for admission number ${selectedTransfer.admissionNumber} ` +
            `was declined. Reason: ${declineReason.trim()}`,
          transferId: selectedTransfer.id,
          read: false,
          createdAt: now,
          link: '/transfer',
        }
      );

      setShowDeclineModal(false);
      setSelectedTransfer(null);
      setDeclineReason('');
      alert('Transfer request declined successfully.');
    } catch (error) {
      console.error('Error declining transfer:', error);
      alert('Failed to decline transfer: ' + (error.message || 'Unknown error'));
    } finally {
      setProcessing(false);
    }
  };

  // ============================================================
  // STATUS DISPLAY
  // ============================================================
  const getStatusColor = (transfer) => {
    if (transfer.status === TRANSFER_STATUS.COMPLETED) return 'var(--success)';
    if (transfer.status === TRANSFER_STATUS.DECLINED) return 'var(--danger)';
    if (transfer.status === TRANSFER_STATUS.IN_PROGRESS) return 'var(--info)';
    return 'var(--warning)';
  };

  const getStageDisplay = (transfer) => {
    const stages = {
      [TRANSFER_STAGES.INITIATED]: '⏳ Request Initiated',
      [TRANSFER_STAGES.RELEASE_REQUESTED]: '📤 Awaiting Previous School',
      [TRANSFER_STAGES.RELEASED]: '✅ Student Released',
      [TRANSFER_STAGES.DATA_TRANSFERRED]: '📦 Data Ready',
      [TRANSFER_STAGES.ADMITTED]: '🏫 Student Admitted',
      [TRANSFER_STAGES.COMPLETED]: '🎉 Completed',
    };
    return stages[transfer.stage] || transfer.stage || 'Unknown';
  };

  // ============================================================
  // TRANSFER CARD
  // ============================================================
  const renderTransferCard = (transfer, type) => {
    const isIncoming = type === 'incoming';
    const isOutgoing = type === 'outgoing';

    const isPending = transfer.status === TRANSFER_STATUS.PENDING;
    const isDataReady = transfer.stage === TRANSFER_STAGES.DATA_TRANSFERRED;
    const isCompleted = transfer.status === TRANSFER_STATUS.COMPLETED;
    const isDeclined = transfer.status === TRANSFER_STATUS.DECLINED;
    const statusColor = getStatusColor(transfer);

    return (
      <div
        key={transfer.id}
        className="transfer-card"
        style={{
          background: 'white',
          borderRadius: '12px',
          padding: '20px',
          marginBottom: '15px',
          boxShadow: '0 2px 8px color-mix(in srgb, var(--text) 8%, transparent)',
          borderLeft: `4px solid ${statusColor}`,
        }}
      >
        <div
          className="transfer-header"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '600' }}>
              {transfer.verifiedStudentName ||
                transfer.requestedStudentName ||
                `Admission ${transfer.admissionNumber}`}
            </h3>
            <div style={{ fontSize: '13px', color: 'var(--gray)', marginTop: '4px' }}>
              Admission: <strong>{transfer.admissionNumber}</strong>
            </div>
          </div>

          <div style={{ textAlign: 'right' }}>
            <span
              style={{
                display: 'inline-block',
                padding: '4px 12px',
                borderRadius: '20px',
                fontSize: '12px',
                fontWeight: '600',
                background: `${statusColor}20`,
                color: statusColor,
              }}
            >
              {transfer.status
                ?.replace(/_/g, ' ')
                .replace(/\b\w/g, (char) => char.toUpperCase())}
            </span>
            <div style={{ fontSize: '12px', color: 'var(--gray)', marginTop: '5px' }}>
              {getStageDisplay(transfer)}
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '10px',
            marginTop: '15px',
            padding: '12px',
            background: 'var(--light)',
            borderRadius: '8px',
            fontSize: '13px',
          }}
        >
          <div>
            <strong>From:</strong> {transfer.releasingSchoolName}
          </div>
          <div>
            <strong>To:</strong> {transfer.receivingSchoolName}
          </div>
          <div>
            <strong>Reason:</strong> {transfer.reason || 'N/A'}
          </div>
          <div>
            <strong>Requested:</strong>{' '}
            {transfer.createdAt
              ? new Date(transfer.createdAt).toLocaleDateString()
              : 'N/A'}
          </div>
        </div>

        {transfer.notes && (
          <div
            style={{
              marginTop: '10px',
              padding: '10px',
              background: 'var(--surface)',
              borderRadius: '8px',
              fontSize: '13px',
            }}
          >
            <strong>Notes:</strong> {transfer.notes}
          </div>
        )}

        {transfer.declineReason && (
          <div
            style={{
              marginTop: '10px',
              padding: '10px',
              background: 'var(--surface-subtle)',
              borderRadius: '8px',
              borderLeft: '3px solid var(--warning)',
              fontSize: '13px',
            }}
          >
            <strong>Decline Reason:</strong> {transfer.declineReason}
          </div>
        )}

        <div style={{ marginTop: '15px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          {isIncoming && isPending && (
            <>
              <button
                className="btn btn-success"
                onClick={() => openReleaseModal(transfer)}
                disabled={processing}
              >
                <i className="fas fa-user-check"></i> Verify & Release
              </button>
              <button
                className="btn btn-danger"
                onClick={() => {
                  setSelectedTransfer(transfer);
                  setShowDeclineModal(true);
                }}
                disabled={processing}
              >
                <i className="fas fa-times"></i> Decline
              </button>
            </>
          )}

          {isIncoming && isDataReady && (
            <button
              className="btn btn-primary"
              onClick={() => handleAdmitStudent(transfer)}
              disabled={processing}
            >
              <i className="fas fa-user-plus"></i> Admit Student
            </button>
          )}

          {isOutgoing && transfer.stage === TRANSFER_STAGES.RELEASE_REQUESTED && (
            <span
              style={{
                color: 'var(--warning)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '7px',
              }}
            >
              <i className="fas fa-clock"></i> Awaiting verification and release from previous school
            </span>
          )}

          {isOutgoing && isDataReady && (
            <span
              style={{
                color: 'var(--info)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '7px',
              }}
            >
              <i className="fas fa-box"></i> Data has been released. Awaiting admission.
            </span>
          )}

          {isCompleted && (
            <span
              style={{
                color: 'var(--success)',
                fontWeight: '600',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '7px',
              }}
            >
              <i className="fas fa-check-circle"></i> Transfer Completed
            </span>
          )}

          {isDeclined && (
            <span
              style={{
                color: 'var(--danger)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '7px',
              }}
            >
              <i className="fas fa-times-circle"></i> Transfer Declined
            </span>
          )}

          <button
            className="btn btn-outline"
            onClick={() => {
              const history = transfer.history || [];
              const message =
                history.length > 0
                  ? history
                      .map((item) => `${new Date(item.timestamp).toLocaleString()} - ${item.note}`)
                      .join('\n')
                  : 'No history available.';
              alert(`Transfer History\n\n${message}`);
            }}
          >
            <i className="fas fa-history"></i> View History
          </button>
        </div>
      </div>
    );
  };

  // ============================================================
  // LOADING
  // ============================================================
  if (loading) {
    return <LoadingSpinner fullScreen text="Loading transfers..." />;
  }

  // ============================================================
  // RENDER (identical to the original)
  // ============================================================
  return (
    <Layout title="Student Transfer Management">
      <style>{`
        .transfer-container {
          max-width: 1200px;
          margin: 0 auto;
        }
        .transfer-tabs {
          display: flex;
          gap: 5px;
          border-bottom: 2px solid var(--border);
          margin-bottom: 25px;
          flex-wrap: wrap;
        }
        .transfer-tab {
          padding: 12px 24px;
          border: none;
          background: transparent;
          color: var(--gray);
          font-weight: 600;
          cursor: pointer;
          transition: all 0.3s;
          font-size: 14px;
          border-bottom: 3px solid transparent;
          margin-bottom: -2px;
        }
        .transfer-tab:hover {
          color: var(--secondary);
        }
        .transfer-tab.active {
          color: var(--primary);
          border-bottom-color: var(--primary);
        }
        .transfer-tab .badge {
          display: inline-block;
          padding: 1px 8px;
          border-radius: 12px;
          font-size: 11px;
          font-weight: 600;
          margin-left: 6px;
        }
        .badge.incoming {
          background: var(--surface-subtle);
          color: var(--brand-primary);
        }
        .badge.outgoing {
          background: var(--surface-subtle);
          color: var(--warning);
        }
        .transfer-form-section {
          background: white;
          border-radius: 12px;
          padding: 25px;
          box-shadow: var(--shadow);
          margin-bottom: 25px;
        }
        .transfer-form-section h2 {
          font-size: 18px;
          color: var(--secondary);
          margin-bottom: 20px;
        }
        .form-group {
          margin-bottom: 20px;
        }
        .form-group label {
          display: block;
          font-size: 14px;
          font-weight: 600;
          color: var(--secondary);
          margin-bottom: 6px;
        }
        .required {
          color: var(--danger);
        }
        .form-group input,
        .form-group select,
        .form-group textarea {
          width: 100%;
          padding: 10px 15px;
          border: 2px solid var(--border);
          border-radius: 8px;
          font-size: 14px;
          transition: all 0.3s;
          background: white;
          color: var(--secondary);
          box-sizing: border-box;
        }
        .form-group input:focus,
        .form-group select:focus,
        .form-group textarea:focus {
          outline: none;
          border-color: var(--primary);
        }
        .search-results {
          position: absolute;
          top: 100%;
          left: 0;
          right: 0;
          background: white;
          border: 2px solid var(--border);
          border-radius: 8px;
          max-height: 220px;
          overflow-y: auto;
          z-index: 100;
          margin-top: 4px;
          box-shadow: var(--shadow-lg);
        }
        .search-result-item {
          padding: 12px 15px;
          cursor: pointer;
          transition: all 0.2s;
          border-bottom: 1px solid var(--border);
        }
        .search-result-item:hover {
          background: var(--light);
        }
        .school-name {
          font-weight: 600;
          color: var(--secondary);
        }
        .school-details {
          font-size: 12px;
          color: var(--gray);
          margin-top: 3px;
        }
        .selected-info {
          background: var(--light);
          border-radius: 8px;
          padding: 15px;
          margin: 15px 0;
        }
        .selected-info .label {
          font-size: 12px;
          color: var(--gray);
          font-weight: 500;
        }
        .selected-info .value {
          font-size: 15px;
          font-weight: 600;
          color: var(--secondary);
          margin-top: 3px;
        }
        .form-row {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 20px;
        }
        .btn {
          padding: 10px 20px;
          border: none;
          border-radius: 8px;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.3s;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          font-size: 14px;
        }
        .btn-primary {
          background: var(--primary);
          color: white;
        }
        .btn-primary:hover {
          background: var(--primary-dark);
          transform: translateY(-1px);
        }
        .btn-success {
          background: var(--success);
          color: white;
        }
        .btn-success:hover {
          opacity: 0.9;
        }
        .btn-danger {
          background: var(--danger);
          color: white;
        }
        .btn-danger:hover {
          opacity: 0.9;
        }
        .btn-outline {
          background: transparent;
          border: 2px solid var(--border);
          color: var(--secondary);
        }
        .btn-outline:hover {
          border-color: var(--primary);
          color: var(--primary);
        }
        .btn:disabled {
          opacity: 0.6;
          cursor: not-allowed;
          transform: none !important;
        }
        .modal-overlay {
          position: fixed;
          inset: 0;
          background: color-mix(in srgb, var(--text) 50%, transparent);
          z-index: 1000;
          display: none;
          align-items: center;
          justify-content: center;
          padding: 20px;
          backdrop-filter: blur(4px);
        }
        .modal-overlay.active {
          display: flex;
        }
        .modal {
          background: white;
          border-radius: 16px;
          max-width: 550px;
          width: 100%;
          max-height: 90vh;
          overflow-y: auto;
          padding: 30px;
          box-sizing: border-box;
        }
        .modal-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 20px;
        }
        .modal-header h2 {
          font-size: 21px;
          color: var(--secondary);
          margin: 0;
        }
        .modal-close {
          width: 38px;
          height: 38px;
          border: none;
          border-radius: 50%;
          background: var(--light);
          cursor: pointer;
          font-size: 18px;
        }
        .modal-footer {
          display: flex;
          gap: 10px;
          justify-content: flex-end;
          margin-top: 25px;
          padding-top: 20px;
          border-top: 1px solid var(--border);
        }
        .verification-box {
          padding: 15px;
          border-radius: 10px;
          background: var(--light);
          margin: 15px 0;
        }
        .student-verified {
          background: var(--surface-subtle);
          border: 1px solid var(--border);
        }
        .student-notice {
          padding: 12px;
          background: var(--surface-subtle);
          border-radius: 8px;
          color: var(--warning);
          font-size: 13px;
          margin-top: 15px;
        }
        @media (max-width: 768px) {
          .form-row {
            grid-template-columns: 1fr;
          }
          .transfer-tabs {
            flex-wrap: nowrap;
            overflow-x: auto;
          }
          .transfer-tab {
            white-space: nowrap;
            padding: 10px 16px;
            font-size: 13px;
          }
          .transfer-card {
            padding: 15px !important;
          }
          .transfer-header {
            flex-direction: column;
          }
        }
      `}</style>

      <div className="transfer-container">
        {/* TABS */}
        <div className="transfer-tabs">
          <button
            className={`transfer-tab ${activeTab === 'new' ? 'active' : ''}`}
            onClick={() => setActiveTab('new')}
          >
            <i className="fas fa-plus"></i> New Transfer
          </button>

          <button
            className={`transfer-tab ${activeTab === 'incoming' ? 'active' : ''}`}
            onClick={() => setActiveTab('incoming')}
          >
            <i className="fas fa-arrow-down"></i> Requests
            {incomingTransfers.length > 0 && (
              <span className="badge incoming">{incomingTransfers.length}</span>
            )}
          </button>

          <button
            className={`transfer-tab ${activeTab === 'outgoing' ? 'active' : ''}`}
            onClick={() => setActiveTab('outgoing')}
          >
            <i className="fas fa-arrow-up"></i> My Requests
            {outgoingTransfers.length > 0 && (
              <span className="badge outgoing">{outgoingTransfers.length}</span>
            )}
          </button>

          <button
            className={`transfer-tab ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => setActiveTab('history')}
          >
            <i className="fas fa-history"></i> History
          </button>
        </div>

        {/* NEW TRANSFER */}
        {activeTab === 'new' && (
          <div className="transfer-form-section">
            <h2>
              <i className="fas fa-exchange-alt"></i> Request Student Transfer
            </h2>

            <p style={{ color: 'var(--gray)', fontSize: '14px', marginBottom: '25px' }}>
              Find the student's previous school and submit a transfer request. The previous school
              will verify the admission number before releasing the student's records.
            </p>

            <div className="form-group" style={{ position: 'relative' }}>
              <label>
                Previous School <span className="required">*</span>
              </label>

              <input
                type="text"
                placeholder="Type school name to search..."
                value={schoolSearch}
                onChange={(event) => {
                  setSchoolSearch(event.target.value);
                  if (selectedSchool && event.target.value !== (selectedSchool.name || selectedSchool.schoolName)) {
                    setSelectedSchool(null);
                  }
                }}
                disabled={processing}
                autoComplete="off"
              />

              {searchingSchools && (
                <div style={{ position: 'absolute', right: '12px', top: '39px' }}>
                  <i className="fas fa-spinner fa-spin"></i>
                </div>
              )}

              {searchResults.length > 0 && (
                <div className="search-results">
                  {searchResults.map((school) => (
                    <div
                      key={school.id}
                      className="search-result-item"
                      onClick={() => handleSchoolSelect(school)}
                    >
                      <div className="school-name">
                        {school.name || school.schoolName}
                      </div>
                      <div className="school-details">
                        {school.city || ''}
                        {school.country ? ` • ${school.country}` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {selectedSchool && (
              <div className="selected-info">
                <div className="label">Previous School Selected</div>
                <div className="value">
                  <i className="fas fa-school"></i>{' '}
                  {selectedSchool.name || selectedSchool.schoolName}
                </div>
                <div style={{ fontSize: '13px', color: 'var(--gray)', marginTop: '5px' }}>
                  {selectedSchool.city || ''}
                  {selectedSchool.country ? ` • ${selectedSchool.country}` : ''}
                </div>
              </div>
            )}

            <div className="form-group">
              <label>
                Student Admission Number <span className="required">*</span>
              </label>
              <input
                type="text"
                placeholder="Enter admission number"
                value={admissionNumber}
                onChange={(event) => setAdmissionNumber(event.target.value)}
                disabled={!selectedSchool || processing}
              />
              <div className="student-notice">
                <i className="fas fa-shield-alt"></i> The receiving school does not directly access
                the previous school's student database. The previous school will verify this
                admission number.
              </div>
            </div>

            <div className="form-group">
              <label>
                Student Name
                <span style={{ fontWeight: 'normal', color: 'var(--gray)' }}> (optional)</span>
              </label>
              <input
                type="text"
                placeholder="If known, enter student's name"
                value={studentName}
                onChange={(event) => setStudentName(event.target.value)}
                disabled={!selectedSchool || processing}
              />
            </div>

            <div className="form-row">
              <div className="form-group">
                <label>
                  Reason for Transfer <span className="required">*</span>
                </label>
                <select
                  value={transferReason}
                  onChange={(event) => setTransferReason(event.target.value)}
                  disabled={!selectedSchool || processing}
                >
                  <option value="">Select reason...</option>
                  <option value="parental_relocation">Parental Relocation</option>
                  <option value="academic_transition">Academic Transition</option>
                  <option value="family_move">Family Move</option>
                  <option value="financial">Financial Reasons</option>
                  <option value="sports">Sports/Special Program</option>
                  <option value="other">Other</option>
                </select>
              </div>

              <div className="form-group">
                <label>Transfer Notes</label>
                <textarea
                  rows="3"
                  placeholder="Additional information..."
                  value={transferNotes}
                  onChange={(event) => setTransferNotes(event.target.value)}
                  disabled={!selectedSchool || processing}
                />
              </div>
            </div>

            <button
              className="btn btn-primary"
              style={{ width: '100%', padding: '14px' }}
              onClick={handleInitiateTransfer}
              disabled={
                processing ||
                !isOnline ||
                !selectedSchool ||
                !admissionNumber.trim() ||
                !transferReason
              }
            >
              {processing ? (
                <>
                  <i className="fas fa-spinner fa-spin"></i> Sending Request...
                </>
              ) : (
                <>
                  <i className="fas fa-paper-plane"></i> Send Transfer Request
                </>
              )}
            </button>
          </div>
        )}

        {/* INCOMING */}
        {activeTab === 'incoming' && (
          <div>
            <h3 style={{ marginBottom: '15px' }}>
              <i className="fas fa-arrow-down"></i> Transfer Requests
            </h3>

            {incomingTransfers.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '50px' }}>
                <i className="fas fa-inbox" style={{ fontSize: '48px', color: 'var(--border)' }}></i>
                <h3>No Transfer Requests</h3>
                <p style={{ color: 'var(--gray)' }}>
                  There are no pending transfer requests for your school.
                </p>
              </div>
            ) : (
              incomingTransfers.map((transfer) => renderTransferCard(transfer, 'incoming'))
            )}
          </div>
        )}

        {/* OUTGOING */}
        {activeTab === 'outgoing' && (
          <div>
            <h3 style={{ marginBottom: '15px' }}>
              <i className="fas fa-arrow-up"></i> My Transfer Requests
            </h3>

            {outgoingTransfers.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '50px' }}>
                <i className="fas fa-paper-plane" style={{ fontSize: '48px', color: 'var(--border)' }}></i>
                <h3>No Active Requests</h3>
                <p style={{ color: 'var(--gray)' }}>
                  You have not submitted any active transfer requests.
                </p>
              </div>
            ) : (
              outgoingTransfers.map((transfer) => renderTransferCard(transfer, 'outgoing'))
            )}
          </div>
        )}

        {/* HISTORY */}
        {activeTab === 'history' && (
          <div>
            <h3 style={{ marginBottom: '15px' }}>
              <i className="fas fa-history"></i> Transfer History
            </h3>

            {transfers.filter(
              (t) => t.status === TRANSFER_STATUS.COMPLETED || t.status === TRANSFER_STATUS.DECLINED
            ).length === 0 ? (
              <div style={{ textAlign: 'center', padding: '50px' }}>
                <i className="fas fa-history" style={{ fontSize: '48px', color: 'var(--border)' }}></i>
                <h3>No Transfer History</h3>
                <p style={{ color: 'var(--gray)' }}>
                  Completed and declined transfers will appear here.
                </p>
              </div>
            ) : (
              transfers
                .filter(
                  (t) =>
                    t.status === TRANSFER_STATUS.COMPLETED ||
                    t.status === TRANSFER_STATUS.DECLINED
                )
                .map((transfer) => renderTransferCard(transfer, 'history'))
            )}
          </div>
        )}
      </div>

      {/* RELEASE MODAL */}
      <div className={`modal-overlay ${showReleaseModal ? 'active' : ''}`}>
        <div className="modal">
          <div className="modal-header">
            <h2>Verify Student Transfer</h2>
            <button
              className="modal-close"
              onClick={() => {
                setShowReleaseModal(false);
                setReleaseTransfer(null);
                setReleaseStudent(null);
              }}
            >
              <i className="fas fa-times"></i>
            </button>
          </div>

          {releaseTransfer && (
            <>
              <div className="verification-box">
                <div style={{ fontSize: '12px', color: 'var(--gray)' }}>Transfer requested by</div>
                <strong>{releaseTransfer.receivingSchoolName}</strong>
                <div style={{ marginTop: '15px', fontSize: '13px' }}>
                  <strong>Admission Number:</strong> {releaseTransfer.admissionNumber}
                </div>
                {releaseTransfer.requestedStudentName && (
                  <div style={{ marginTop: '5px', fontSize: '13px' }}>
                    <strong>Name supplied:</strong> {releaseTransfer.requestedStudentName}
                  </div>
                )}
              </div>

              {!releaseStudent && (
                <>
                  <p style={{ color: 'var(--secondary)' }}>
                    Search your school's student records to verify the admission number before
                    releasing the student.
                  </p>
                  <button
                    className="btn btn-primary"
                    style={{ width: '100%' }}
                    onClick={verifyStudentForRelease}
                    disabled={releaseSearching || processing}
                  >
                    {releaseSearching ? (
                      <>
                        <i className="fas fa-spinner fa-spin"></i> Verifying...
                      </>
                    ) : (
                      <>
                        <i className="fas fa-search"></i> Verify Student
                      </>
                    )}
                  </button>
                </>
              )}

              {releaseStudent && (
                <>
                  <div className="verification-box student-verified">
                    <div style={{ fontSize: '12px', color: 'var(--gray)' }}>Student Verified</div>
                    <h3 style={{ margin: '5px 0' }}>
                      {releaseStudent.firstName} {releaseStudent.lastName}
                    </h3>
                    <div style={{ fontSize: '13px' }}>
                      <strong>Admission:</strong> {releaseStudent.studentId}
                    </div>
                    {releaseStudent.class && (
                      <div style={{ fontSize: '13px', marginTop: '4px' }}>
                        <strong>Class:</strong> {releaseStudent.class}
                      </div>
                    )}
                  </div>

                  <div className="student-notice">
                    <i className="fas fa-info-circle"></i> By releasing this student, their academic
                    records will be packaged securely for the receiving school.
                  </div>

                  <div className="modal-footer">
                    <button
                      className="btn btn-outline"
                      onClick={() => {
                        setShowReleaseModal(false);
                        setReleaseTransfer(null);
                        setReleaseStudent(null);
                      }}
                    >
                      Cancel
                    </button>

                    <button
                      className="btn btn-success"
                      onClick={handleReleaseStudent}
                      disabled={processing}
                    >
                      {processing ? (
                        <>
                          <i className="fas fa-spinner fa-spin"></i> Releasing...
                        </>
                      ) : (
                        <>
                          <i className="fas fa-check"></i> Confirm Release
                        </>
                      )}
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* DECLINE MODAL */}
      <div className={`modal-overlay ${showDeclineModal ? 'active' : ''}`}>
        <div className="modal">
          <div className="modal-header">
            <h2>Decline Transfer</h2>
            <button
              className="modal-close"
              onClick={() => {
                setShowDeclineModal(false);
                setSelectedTransfer(null);
                setDeclineReason('');
              }}
            >
              <i className="fas fa-times"></i>
            </button>
          </div>

          <p style={{ color: 'var(--secondary)' }}>
            Please provide a reason for declining this transfer request.
          </p>

          <div className="form-group">
            <label>
              Reason <span className="required">*</span>
            </label>
            <textarea
              rows="5"
              placeholder="Explain why the transfer cannot be released..."
              value={declineReason}
              onChange={(event) => setDeclineReason(event.target.value)}
            />
          </div>

          <div className="modal-footer">
            <button
              className="btn btn-outline"
              onClick={() => {
                setShowDeclineModal(false);
                setSelectedTransfer(null);
                setDeclineReason('');
              }}
            >
              Cancel
            </button>

            <button
              className="btn btn-danger"
              onClick={handleDeclineTransfer}
              disabled={processing || !declineReason.trim()}
            >
              {processing ? 'Processing...' : 'Decline Transfer'}
            </button>
          </div>
        </div>
      </div>
    </Layout>
  );
}
