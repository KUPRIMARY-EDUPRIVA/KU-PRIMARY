// src/pages/Transcripts.jsx
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { getSupabaseClient } from '../services/supabaseAuth';
import { normalizeAdmissionNumber } from '../services/admissionNumberService';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { downloadTranscriptPDF } from '../services/pdf';
import { isSchoolAdminRole } from '../utils/roles';
import './Transcripts.css';

const ARCHIVE_TABLE = 'edupriva_transcript_archive';

const toDate = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

const displayName = (student) =>
    [student?.firstName, student?.lastName].filter(Boolean).join(' ') || 'Student';

const flattenRow = (row) => ({ id: row.firestore_id, ...(row.document || {}) });

/**
 * Group archived score rows into "student-year" summaries.
 * Each summary is one archived academic year for one student —
 * e.g. "Jane Doe, Grade 3, 2026" — with all the score rows for
 * that year bundled in.
 */
function groupArchivedByStudentYear(rows) {
    const byKey = new Map();

    for (const row of rows) {
        // Prefer studentId, fall back to admission number so imports still group.
        const studentKey =
            row.studentId ||
            (row.admissionNumber ? `adm:${row.admissionNumber}` : null);
        if (!studentKey) continue;

        const year = String(row.year || row.academicYear || 'unknown');
        const key = `${studentKey}::${year}`;

        if (!byKey.has(key)) {
            byKey.set(key, {
                id: key,
                studentId: row.studentId || null,
                admissionNumber: row.admissionNumber || '',
                firstName: row.firstName || '',
                lastName: row.lastName || '',
                studentName:
                    row.studentName ||
                    `${row.firstName || ''} ${row.lastName || ''}`.trim() ||
                    'Student',
                class: row.class || '',
                level: row.level || '',
                gender: row.gender || '',
                academicYear: year,
                year,
                archivedAt: row.archivedAt || '',
                scores: [],
                promotionHistory: [],
            });
        }

        const summary = byKey.get(key);
        summary.scores.push(row);

        // Anything the promotion flow stored gets surfaced too, if present.
        if (Array.isArray(row.history)) {
            summary.promotionHistory.push(...row.history);
        }
    }

    return [...byKey.values()].sort((a, b) => {
        const yearDiff = Number(b.academicYear) - Number(a.academicYear);
        if (yearDiff) return yearDiff;
        return displayName(a).localeCompare(displayName(b));
    });
}

export default function Transcripts() {
    const { userData, userRole } = useAuth();
    const schoolId = userData?.schoolId;
    const isAdmin = isSchoolAdminRole(userRole || userData?.role);

    const [archiveRows, setArchiveRows] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [searchTerm, setSearchTerm] = useState('');
    const [selectedYear, setSelectedYear] = useState('all');
    const [selectedRecord, setSelectedRecord] = useState(null);
    const [exporting, setExporting] = useState(false);
    const [notice, setNotice] = useState('');

    /* ==========================================================
       Load every archived score row for this school.
       One query — grouping happens client-side.
       ========================================================== */
    const loadArchive = useCallback(async () => {
        if (!schoolId || !isAdmin) {
            setLoading(false);
            return;
        }
        setLoading(true);
        setLoadError('');
        try {
            const supabase = getSupabaseClient();
            if (!supabase) throw new Error('Supabase is not configured.');

            const { data, error } = await supabase
                .from(ARCHIVE_TABLE)
                .select('firestore_id, document')
                .eq('school_id', schoolId);

            if (error) throw error;
            setArchiveRows((data || []).map(flattenRow));
        } catch (err) {
            console.error('Error loading transcript archive:', err);
            setLoadError(err.message || 'Could not load archived transcripts.');
        } finally {
            setLoading(false);
        }
    }, [schoolId, isAdmin]);

    useEffect(() => {
        loadArchive();
    }, [loadArchive]);

    /* ==========================================================
       Derived list — grouped into student-year summaries
       ========================================================== */
    const allSummaries = useMemo(
        () => groupArchivedByStudentYear(archiveRows),
        [archiveRows]
    );

    const years = useMemo(
        () =>
            [...new Set(allSummaries.map((s) => s.academicYear))]
                .filter(Boolean)
                .sort((a, b) => Number(b) - Number(a)),
        [allSummaries]
    );

    const filteredSummaries = useMemo(() => {
        const term = searchTerm.trim().toLowerCase();
        return allSummaries
            .filter(
                (s) => selectedYear === 'all' || s.academicYear === selectedYear
            )
            .filter((s) => {
                if (!term) return true;
                return (
                    s.studentName.toLowerCase().includes(term) ||
                    String(s.admissionNumber || '').toLowerCase().includes(term)
                );
            });
    }, [allSummaries, selectedYear, searchTerm]);

    /* ==========================================================
       Export PDF for one selected archive record
       ========================================================== */
    const handleExport = async () => {
        if (!selectedRecord) return;
        setExporting(true);
        setNotice('');
        try {
            // downloadTranscriptPDF expects `(student, scores, schoolBranding)`.
            // Build the student object and scores array from the summary.
            const studentForPdf = {
                id: selectedRecord.studentId,
                firstName: selectedRecord.firstName,
                lastName: selectedRecord.lastName,
                admissionNumber: selectedRecord.admissionNumber,
                class: selectedRecord.class,
                level: selectedRecord.level,
                academicYear: selectedRecord.academicYear,
                gender: selectedRecord.gender,
                archivedAt: selectedRecord.archivedAt,
                history: selectedRecord.promotionHistory,
            };
            const result = await downloadTranscriptPDF(
                studentForPdf,
                selectedRecord.scores,
                userData
            );
            setNotice(
                `Transcript saved${
                    result?.filename ? ` as ${result.filename}` : ' to Downloads'
                }.`
            );
        } catch (err) {
            console.error('Transcript PDF export failed:', err);
            setNotice(`Transcript export failed: ${err.message}`);
        } finally {
            setExporting(false);
        }
    };

    /* ==========================================================
       Guards
       ========================================================== */
    if (!isAdmin) {
        return (
            <Layout title="Transcripts">
                <div className="transcripts-denied">
                    <h2>Access denied</h2>
                    <p>Student transcripts are available to school administrators only.</p>
                </div>
            </Layout>
        );
    }

    if (loading) {
        return (
            <Layout title="Transcripts">
                <LoadingSpinner fullScreen text="Loading transcript archive..." />
            </Layout>
        );
    }

    /* ==========================================================
       Render
       ========================================================== */
    return (
        <Layout title="Student Transcripts">
            <main className="transcripts-page">
                <header className="transcripts-header">
                    <div>
                        <h1>Student Transcripts &amp; Archives</h1>
                        <p>
                            Every year a student completes is archived here — Grade 3 2026,
                            Grade 4 2027, and so on.
                        </p>
                    </div>
                    <button
                        type="button"
                        className="transcripts-button secondary"
                        onClick={loadArchive}
                    >
                        <i className="fas fa-sync-alt" aria-hidden="true"></i> Refresh
                    </button>
                </header>

                {loadError && (
                    <div className="transcripts-notice error" role="alert">
                        {loadError}
                    </div>
                )}
                {notice && (
                    <div className="transcripts-notice" role="status">
                        {notice}
                    </div>
                )}

                <section className="transcripts-toolbar">
                    <label>
                        Academic year
                        <select
                            value={selectedYear}
                            onChange={(e) => setSelectedYear(e.target.value)}
                        >
                            <option value="all">All years</option>
                            {years.map((y) => (
                                <option key={y} value={y}>
                                    {y}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="transcripts-search">
                        Search students
                        <input
                            type="search"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            placeholder="Name or admission number"
                        />
                    </label>
                </section>

                <div
                    className={`transcripts-content${
                        selectedRecord ? ' has-selection' : ''
                    }`}
                >
                    <section className="transcripts-card transcripts-list">
                        <h2>
                            Archived academic years{' '}
                            <span>({filteredSummaries.length})</span>
                        </h2>
                        {!filteredSummaries.length ? (
                            <div className="transcripts-empty">
                                <i className="fas fa-archive" aria-hidden="true"></i>
                                <strong>No archived years found</strong>
                                <p>
                                    Try another year or search term. Archived transcripts
                                    appear here after each academic year closes.
                                </p>
                            </div>
                        ) : (
                            <div className="transcripts-table-scroll">
                                <table>
                                    <thead>
                                        <tr>
                                            <th>Admission No.</th>
                                            <th>Student</th>
                                            <th>Class</th>
                                            <th>Year</th>
                                            <th></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {filteredSummaries.map((record) => (
                                            <tr
                                                key={record.id}
                                                className={
                                                    selectedRecord?.id === record.id
                                                        ? 'selected'
                                                        : ''
                                                }
                                            >
                                                <td>{record.admissionNumber || '—'}</td>
                                                <td>{record.studentName}</td>
                                                <td>{record.class || record.level || '—'}</td>
                                                <td>{record.academicYear}</td>
                                                <td>
                                                    <button
                                                        type="button"
                                                        className="transcripts-button view"
                                                        onClick={() => {
                                                            setSelectedRecord(record);
                                                            setNotice('');
                                                        }}
                                                    >
                                                        View
                                                    </button>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>

                    {selectedRecord && (
                        <section className="transcripts-card transcripts-detail">
                            <header>
                                <div>
                                    <h2>Official academic transcript</h2>
                                    <p>
                                        {selectedRecord.studentName} ·{' '}
                                        {selectedRecord.admissionNumber || '—'} ·{' '}
                                        {selectedRecord.class || selectedRecord.level || '—'} ·{' '}
                                        {selectedRecord.academicYear}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    className="transcripts-close"
                                    onClick={() => {
                                        setSelectedRecord(null);
                                        setNotice('');
                                    }}
                                    aria-label="Close transcript"
                                >
                                    <i className="fas fa-times"></i>
                                </button>
                            </header>

                            <div className="transcripts-student-facts">
                                <div>
                                    <span>Academic year</span>
                                    <strong>{selectedRecord.academicYear}</strong>
                                </div>
                                <div>
                                    <span>Class / level</span>
                                    <strong>
                                        {[selectedRecord.class, selectedRecord.level]
                                            .filter(Boolean)
                                            .join(' / ') || '—'}
                                    </strong>
                                </div>
                                <div>
                                    <span>Gender</span>
                                    <strong>{selectedRecord.gender || '—'}</strong>
                                </div>
                                <div>
                                    <span>Archived</span>
                                    <strong>
                                        {toDate(selectedRecord.archivedAt)?.toLocaleDateString() ||
                                            '—'}
                                    </strong>
                                </div>
                            </div>

                            <h3>Academic results</h3>
                            <div className="transcripts-table-scroll">
                                <table>
                                    <thead>
                                        <tr>
                                            <th>Term</th>
                                            <th>Assessment</th>
                                            <th>Subject</th>
                                            <th>Score</th>
                                            <th>Grade</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {selectedRecord.scores.map((score) => (
                                            <tr key={score.id}>
                                                <td>{score.term || '—'}</td>
                                                <td>
                                                    {score.assessmentType ||
                                                        score.assessment ||
                                                        '—'}
                                                </td>
                                                <td>
                                                    {score.subject ||
                                                        score.subjectName ||
                                                        '—'}
                                                </td>
                                                <td>
                                                    {score.score ?? '—'}
                                                    {score.outOf
                                                        ? ` / ${score.outOf}`
                                                        : ''}
                                                </td>
                                                <td>{score.grade || '—'}</td>
                                            </tr>
                                        ))}
                                        {!selectedRecord.scores.length && (
                                            <tr>
                                                <td
                                                    colSpan="5"
                                                    className="transcripts-no-results"
                                                >
                                                    No scores found in this archive.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>

                            {selectedRecord.promotionHistory.length > 0 && (
                                <>
                                    <h3>Promotion history</h3>
                                    <div className="transcripts-table-scroll">
                                        <table>
                                            <thead>
                                                <tr>
                                                    <th>Year</th>
                                                    <th>Previous class</th>
                                                    <th>Promoted to</th>
                                                    <th>Date</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {selectedRecord.promotionHistory
                                                    .filter((r) => r.type === 'promotion')
                                                    .map((r, idx) => (
                                                        <tr key={idx}>
                                                            <td>
                                                                {r.year ||
                                                                    r.academicYear ||
                                                                    '—'}
                                                            </td>
                                                            <td>
                                                                {[r.fromLevel, r.fromClass]
                                                                    .filter(Boolean)
                                                                    .join(' / ') || '—'}
                                                            </td>
                                                            <td>
                                                                {[r.toLevel, r.toClass]
                                                                    .filter(Boolean)
                                                                    .join(' / ') || '—'}
                                                            </td>
                                                            <td>
                                                                {toDate(r.date)?.toLocaleDateString() ||
                                                                    '—'}
                                                            </td>
                                                        </tr>
                                                    ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </>
                            )}

                            <div className="transcripts-actions">
                                <button
                                    type="button"
                                    className="transcripts-button secondary"
                                    onClick={() => window.print()}
                                >
                                    <i className="fas fa-print" aria-hidden="true"></i> Print
                                </button>
                                <button
                                    type="button"
                                    className="transcripts-button primary"
                                    onClick={handleExport}
                                    disabled={exporting}
                                >
                                    <i
                                        className={`fas ${
                                            exporting
                                                ? 'fa-spinner fa-spin'
                                                : 'fa-file-pdf'
                                        }`}
                                        aria-hidden="true"
                                    ></i>
                                    {exporting ? 'Saving PDF…' : 'Export PDF'}
                                </button>
                            </div>
                        </section>
                    )}
                </div>
            </main>
        </Layout>
    );
}
