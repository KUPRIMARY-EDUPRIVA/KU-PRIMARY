import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { getLegalDocument } from '../services/legalDocuments';
import './LegalDocument.css';

export default function LegalDocument({ documentType }) {
    const [document, setDocument] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    useEffect(() => {
        let active = true;
        getLegalDocument(documentType)
            .then((result) => {
                if (active) {
                    setDocument(result);
                    setError('');
                }
            })
            .catch((loadError) => {
                if (active) setError(loadError.message || 'Could not load this document.');
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => { active = false; };
    }, [documentType]);

    if (loading) return <LoadingSpinner fullScreen text="Loading document..." />;

    return (
        <main className="ep-legal-page">
            <header className="ep-legal-header">
                <Link to="/login" aria-label="EduPriva login">
                    <img src="/Logo.png" alt="EduPriva" />
                </Link>
                <nav aria-label="Legal documents">
                    <Link to="/terms" aria-current={documentType === 'terms' ? 'page' : undefined}>Terms</Link>
                    <Link to="/privacy" aria-current={documentType === 'privacy' ? 'page' : undefined}>Privacy</Link>
                </nav>
            </header>
            <article className="ep-legal-content">
                {error ? (
                    <div role="alert" className="ep-legal-error">
                        <h1>Document unavailable</h1>
                        <p>{error}</p>
                        {error.includes('Phase 9') && (
                            <p>Apply <code>migration/phase-9/platform-sms-quota-and-legal-documents.sql</code> in Supabase.</p>
                        )}
                    </div>
                ) : (
                    <>
                        <h1>{document.title}</h1>
                        <p className="ep-legal-updated">
                            Updated {new Date(document.updated_at).toLocaleDateString('en-KE', {
                                day: 'numeric',
                                month: 'long',
                                year: 'numeric',
                            })}
                        </p>
                        <div className="ep-legal-copy">{document.content}</div>
                    </>
                )}
            </article>
        </main>
    );
}
