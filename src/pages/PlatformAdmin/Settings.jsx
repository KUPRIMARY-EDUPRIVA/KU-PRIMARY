import React, { useEffect, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import Layout from '../../components/Layout/Layout';
import LoadingSpinner from '../../components/Common/LoadingSpinner';
import { getLegalDocuments, saveLegalDocument } from '../../services/legalDocuments';
import { showAppNotice } from '../../utils/appNotice';

const DOCUMENT_TYPES = [
    { type: 'terms', label: 'Terms and Conditions' },
    { type: 'privacy', label: 'Privacy Notice' },
];

export default function PlatformSettings() {
    const { currentUser } = useAuth();
    const [documents, setDocuments] = useState({});
    const [activeType, setActiveType] = useState('terms');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let active = true;
        getLegalDocuments()
            .then((rows) => {
                if (!active) return;
                setDocuments(Object.fromEntries(rows.map((row) => [row.document_type, row])));
                setError('');
            })
            .catch((loadError) => {
                if (!active) return;
                setError(loadError.message || 'Could not load legal documents.');
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => { active = false; };
    }, []);

    const activeDocument = documents[activeType] || {
        title: DOCUMENT_TYPES.find(({ type }) => type === activeType)?.label || '',
        content: '',
    };

    const updateDocument = (field, value) => {
        setDocuments((current) => ({
            ...current,
            [activeType]: { ...activeDocument, [field]: value },
        }));
    };

    const handleSave = async (event) => {
        event.preventDefault();
        setSaving(true);
        try {
            const saved = await saveLegalDocument({
                documentType: activeType,
                title: activeDocument.title,
                content: activeDocument.content,
                userId: currentUser?.uid,
            });
            setDocuments((current) => ({ ...current, [activeType]: saved }));
            showAppNotice(`${saved.title} saved and published.`, 'success');
        } catch (saveError) {
            console.error('Platform legal document save failed:', saveError);
            showAppNotice(saveError.message || 'Could not save this document.', 'error');
        } finally {
            setSaving(false);
        }
    };

    if (loading) return <LoadingSpinner fullScreen text="Loading platform settings..." />;

    return (
        <Layout title="Platform Legal Documents">
            <main style={{ maxWidth: 1050, margin: '0 auto', padding: '12px 0 36px' }}>
                <section style={{
                    background: 'var(--surface)',
                    borderRadius: 16,
                    padding: 'clamp(18px, 4vw, 30px)',
                    boxShadow: 'var(--shadow)',
                }}>
                    <h1 style={{ margin: 0, color: 'var(--brand-dark)', fontSize: 24 }}>
                        Login Terms & Privacy Content
                    </h1>
                    <p style={{ color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                        Edit the public documents linked from the login and registration screens. Text is stored as plain text and published immediately after saving.
                    </p>

                    {error && (
                        <div role="alert" style={{
                            background: 'var(--surface)',
                            border: '1px solid var(--border)',
                            borderRadius: 9,
                            color: 'var(--danger)',
                            padding: 14,
                            marginBottom: 16,
                        }}>
                            {error}
                            {error.includes('Phase 9') && (
                                <p style={{ marginBottom: 0 }}>
                                    Apply <code>migration/phase-9/platform-sms-quota-and-legal-documents.sql</code> in Supabase first.
                                </p>
                            )}
                        </div>
                    )}

                    {!error && (
                        <>
                            <div role="tablist" aria-label="Legal document type" style={{
                                display: 'flex',
                                gap: 10,
                                flexWrap: 'wrap',
                                margin: '20px 0',
                            }}>
                                {DOCUMENT_TYPES.map(({ type, label }) => (
                                    <button
                                        key={type}
                                        type="button"
                                        role="tab"
                                        aria-selected={activeType === type}
                                        onClick={() => setActiveType(type)}
                                        style={{
                                            border: activeType === type ? '1px solid var(--border)' : '1px solid var(--border)',
                                            borderRadius: 999,
                                            padding: '10px 16px',
                                            background: activeType === type ? 'var(--surface-subtle)' : 'var(--surface)',
                                            color: 'var(--brand-dark)',
                                            fontWeight: 700,
                                            cursor: 'pointer',
                                        }}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>

                            <form onSubmit={handleSave}>
                                <label style={{ display: 'block', marginBottom: 16, fontWeight: 700, color: 'var(--text-secondary)' }}>
                                    Document title
                                    <input
                                        required
                                        maxLength={160}
                                        value={activeDocument.title}
                                        onChange={(event) => updateDocument('title', event.target.value)}
                                        style={{
                                            display: 'block',
                                            width: '100%',
                                            boxSizing: 'border-box',
                                            marginTop: 6,
                                            padding: 12,
                                            border: '1px solid var(--border)',
                                            borderRadius: 8,
                                            font: 'inherit',
                                        }}
                                    />
                                </label>
                                <label style={{ display: 'block', marginBottom: 8, fontWeight: 700, color: 'var(--text-secondary)' }}>
                                    Document content
                                    <textarea
                                        required
                                        maxLength={50000}
                                        rows={18}
                                        value={activeDocument.content}
                                        onChange={(event) => updateDocument('content', event.target.value)}
                                        style={{
                                            display: 'block',
                                            width: '100%',
                                            boxSizing: 'border-box',
                                            marginTop: 6,
                                            padding: 12,
                                            border: '1px solid var(--border)',
                                            borderRadius: 8,
                                            font: 'inherit',
                                            lineHeight: 1.6,
                                            resize: 'vertical',
                                        }}
                                    />
                                </label>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', color: 'var(--text-secondary)', fontSize: 12 }}>
                                    <span>{activeDocument.content.length.toLocaleString('en-KE')} / 50,000 characters</span>
                                    <span>
                                        {activeDocument.updated_at
                                            ? `Last saved ${new Date(activeDocument.updated_at).toLocaleString('en-KE')}`
                                            : 'Starter draft'}
                                    </span>
                                </div>
                                <button
                                    type="submit"
                                    disabled={saving}
                                    style={{
                                        marginTop: 18,
                                        border: 0,
                                        borderRadius: 8,
                                        padding: '12px 18px',
                                        background: 'var(--brand-primary)',
                                        color: 'var(--surface)',
                                        fontWeight: 700,
                                        cursor: saving ? 'wait' : 'pointer',
                                    }}
                                >
                                    {saving ? 'Saving…' : 'Save and publish'}
                                </button>
                            </form>

                            <p style={{ margin: '18px 0 0', color: 'var(--warning)', fontSize: 13, lineHeight: 1.5 }}>
                                The initial database text is a draft. Have the terms and privacy notice reviewed and completed before relying on them as legal documents.
                            </p>
                        </>
                    )}
                </section>
            </main>
        </Layout>
    );
}
