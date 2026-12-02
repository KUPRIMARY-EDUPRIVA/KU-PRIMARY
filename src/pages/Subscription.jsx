import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { jsPDF } from 'jspdf';
import { useAuth } from '../context/AuthContext';
import { getSupabaseClient } from '../services/supabaseAuth';
import { getSchoolPlatformBilling } from '../services/platformFinanceService';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { showAppNotice } from '../utils/appNotice';

const PLANS = [
    { tier: 'standard', name: 'Standard', price: 8500, sms: 1000, color: 'var(--brand-primary)' },
    { tier: 'premium', name: 'Premium', price: 15000, sms: 2500, color: 'var(--brand-primary)' },
    { tier: 'enterprise', name: 'Enterprise', price: 25000, sms: 5000, color: 'var(--warning)' },
];
const SMS_BUNDLE_PRICE = 500;
const SMS_BUNDLE_SIZE = 1000;
const money = (value) => `KES ${Math.round(Number(value) || 0).toLocaleString('en-KE')}`;
const dateLabel = (value) => value
    ? new Date(value).toLocaleDateString('en-KE', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—';

function paymentDescription(payment) {
    if (payment.payment_kind === 'subscription') {
        const tier = String(payment.tier || 'subscription');
        return `${tier.charAt(0).toUpperCase()}${tier.slice(1)} school subscription · 100 days`;
    }
    return `Extra SMS package · ${Number(payment.sms_units || SMS_BUNDLE_SIZE).toLocaleString('en-KE')} SMS`;
}
function downloadPaymentPdf(payment, schoolName, isReceipt) {
    const pdf = new jsPDF();
    const title = isReceipt ? 'PAYMENT RECEIPT' : 'SUBSCRIPTION INVOICE';
    const reference = isReceipt ? payment.mpesa_receipt : payment.invoice_number;
    pdf.setFontSize(18);
    pdf.text('EduPriva Technologies', 18, 22);
    pdf.setFontSize(15);
    pdf.text(title, 18, 38);
    pdf.setFontSize(10);
    pdf.text(`Reference: ${reference || payment.invoice_number}`, 18, 51);
    pdf.text(`Institution: ${schoolName}`, 18, 61);
    pdf.text(`Description: ${paymentDescription(payment)}`, 18, 71);
    pdf.text(`Amount: ${money(payment.amount_kes)}`, 18, 81);
    pdf.text(`Status: ${isReceipt ? 'PAID' : String(payment.status || '').toUpperCase()}`, 18, 91);
    pdf.text(`Created: ${dateLabel(payment.created_at)}`, 18, 101);
    if (isReceipt) {
        pdf.text(`M-Pesa receipt: ${payment.mpesa_receipt || 'Not supplied'}`, 18, 111);
        pdf.text(`Paid on: ${dateLabel(payment.paid_at)}`, 18, 121);
    } else {
        pdf.text('Payment channel: Safaricom M-Pesa Buy Goods STK Push', 18, 111);
        pdf.text('This invoice is a payment request and is not proof of payment.', 18, 121);
    }
    pdf.setFontSize(9);
    pdf.text('Generated from EduPriva platform billing records.', 18, 145);
    pdf.save(`${payment.invoice_number || 'edupriva-payment'}-${isReceipt ? 'receipt' : 'invoice'}.pdf`);
}

export default function Subscription() {
    const { userData } = useAuth();
    const sourceProject = userData?.sourceProject;
    const schoolId = userData?.schoolId;
    const schoolName = userData?.schoolName || schoolId || 'School';
    const [subscription, setSubscription] = useState(null);
    const [payments, setPayments] = useState([]);
    const [phoneNumber, setPhoneNumber] = useState('');
    const [loading, setLoading] = useState(true);
    const [startingPayment, setStartingPayment] = useState(false);
    const [error, setError] = useState('');

    const loadData = useCallback(async () => {
        if (!sourceProject || !schoolId) {
            setError('Sign in with an approved school administrator account to manage this institution subscription.');
            setLoading(false);
            return;
        }
        try {
            const result = await getSchoolPlatformBilling({ sourceProject, schoolId });
            setSubscription(result.subscription);
            setPayments(result.payments);
            setError('');
        } catch (loadError) {
            console.error('Platform subscription data load failed:', loadError);
            setError(loadError.message || 'Could not load subscription details.');
        } finally {
            setLoading(false);
        }
    }, [schoolId, sourceProject]);

    useEffect(() => {
        loadData();
    }, [loadData]);

    const needsRefresh = useMemo(
        () => payments.some((payment) => ['pending', 'initiating'].includes(payment.status)),
        [payments]
    );

    useEffect(() => {
        if (!needsRefresh || !schoolId || !sourceProject) return undefined;
        const timer = setInterval(async () => {
            try {
                const result = await getSchoolPlatformBilling({ sourceProject, schoolId });
                setSubscription(result.subscription);
                setPayments(result.payments);
            } catch (refreshError) {
                console.warn('Could not refresh platform payment status:', refreshError);
            }
        }, 8000);
        return () => clearInterval(timer);
    }, [needsRefresh, schoolId, sourceProject]);

    const activeSubscription = subscription?.status === 'active'
        && new Date(subscription.expires_at).getTime() > Date.now();
    const smsRemaining = subscription
        ? Math.max(
            Number(subscription.included_sms || 0)
            + Number(subscription.extra_sms || 0)
            - Number(subscription.sms_used || 0),
            0
        )
        : 0;

    const startPayment = async (paymentKind, tier = null) => {
        if (startingPayment) return;
        const phone = phoneNumber.trim();
        if (!phone) {
            showAppNotice('Enter the mobile number that should receive the M-Pesa prompt.', 'warning');
            return;
        }
        setStartingPayment(true);
        try {
            const supabase = getSupabaseClient();
            if (!supabase) throw new Error('Supabase Auth is not configured.');
            const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
            if (sessionError) throw sessionError;
            const accessToken = sessionData.session?.access_token;
            if (!accessToken) throw new Error('Your sign-in session expired. Sign in again.');

            const response = await fetchNetlifyFunction('platform-subscription-stk-push', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    sourceProject,
                    schoolId,
                    phoneNumber: phone,
                    paymentKind,
                    tier,
                    clientRequestId: window.crypto.randomUUID(),
                }),
            });
            let result;
            try {
                result = await response.json();
            } catch {
                throw new Error('The payment service returned an invalid response.');
            }
            if (!response.ok || result?.success !== true) {
                throw new Error(result?.message || 'Could not start the M-Pesa payment.');
            }
            const noticeMessage = result.duplicate
                ? result.status === 'paid'
                    ? `Invoice ${result.invoiceNumber} is already paid.`
                    : result.status === 'failed'
                        ? `Invoice ${result.invoiceNumber} previously failed. Start a new payment request if you still need to pay.`
                        : result.status === 'needs_review'
                            ? `Invoice ${result.invoiceNumber} needs review. Do not retry until its status is checked.`
                            : `Invoice ${result.invoiceNumber} is already ${result.status}. Check payment history before retrying.`
                : result.status === 'initiating'
                    ? result.message || 'This request is being processed. Check payment history before retrying.'
                    : `M-Pesa prompt sent. Invoice ${result.invoiceNumber}. Complete payment on your phone.`;
            const noticeType = result.duplicate && ['failed', 'needs_review'].includes(result.status)
                ? 'warning'
                : 'success';
            showAppNotice(noticeMessage, noticeType);
            await loadData();
        } catch (paymentError) {
            console.error('Platform STK push failed:', paymentError);
            showAppNotice(paymentError.message || 'Could not start the M-Pesa payment.', 'error');
        } finally {
            setStartingPayment(false);
        }
    };

    if (loading) return <LoadingSpinner fullScreen text="Loading subscription data..." />;

    return (
        <Layout title="Subscription & Platform Payments">
            <main style={{ maxWidth: 1150, margin: '0 auto', padding: '10px 0 35px' }}>
                <header style={{
                    background: 'linear-gradient(120deg, var(--navy-800), var(--brand-primary))',
                    color: 'var(--surface)',
                    borderRadius: 16,
                    padding: 26,
                    marginBottom: 22,
                }}>
                    <h1 style={{ margin: 0, fontSize: 24 }}>Subscription & SMS Packages</h1>
                    <p style={{ margin: '8px 0 0', opacity: 0.9 }}>
                        {schoolName} · Payments go to EduPriva using M-Pesa Buy Goods.
                    </p>
                </header>

                {error && (
                    <div role="alert" style={{ background: 'var(--surface)', color: 'var(--danger)', padding: 14, borderRadius: 9, marginBottom: 18 }}>
                        {error}
                        {error.includes('Phase 8') && (
                            <p style={{ margin: '8px 0 0' }}>
                                Apply <code>migration/phase-8/platform-finance-valuation.sql</code> in Supabase first.
                            </p>
                        )}
                        <button type="button" onClick={loadData} style={{ marginLeft: 10 }}>Retry</button>
                    </div>
                )}

                <section style={{
                    background: 'var(--surface)',
                    borderRadius: 13,
                    boxShadow: 'var(--shadow)',
                    padding: 20,
                    marginBottom: 22,
                }}>
                    <h2 style={{ marginTop: 0, color: 'var(--brand-dark)', fontSize: 18 }}>M-Pesa payment number</h2>
                    <label style={{ display: 'block', maxWidth: 420, fontSize: 13, fontWeight: 600 }}>
                        Safaricom mobile number
                        <input
                            type="tel"
                            value={phoneNumber}
                            onChange={(event) => setPhoneNumber(event.target.value)}
                            placeholder="0712 345 678"
                            autoComplete="tel"
                            style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 6, padding: 11, border: '1px solid var(--surface-muted)', borderRadius: 8 }}
                        />
                    </label>
                    <p style={{ color: 'var(--text-secondary)', fontSize: 12, marginBottom: 0 }}>
                        An STK prompt will be sent to this number. EduPriva receives the payment through its configured Buy Goods Till.
                    </p>
                </section>

                <section style={{ marginBottom: 22 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                        <h2 style={{ margin: '0 0 14px', color: 'var(--brand-dark)', fontSize: 18 }}>Termly plans · 100 days</h2>
                        {activeSubscription && (
                            <div style={{ color: 'var(--success)', fontWeight: 700, fontSize: 14, marginBottom: 14 }}>
                                Current {subscription.tier} plan · expires {dateLabel(subscription.expires_at)} · {smsRemaining.toLocaleString('en-KE')} SMS remaining
                            </div>
                        )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 15 }}>
                        {PLANS.map((plan) => (
                            <article key={plan.tier} style={{
                                background: 'var(--surface)',
                                borderRadius: 13,
                                padding: 20,
                                boxShadow: 'var(--shadow)',
                                borderTop: `4px solid ${plan.color}`,
                            }}>
                                <h3 style={{ margin: '0 0 7px', color: plan.color }}>{plan.name}</h3>
                                <div style={{ fontSize: 25, fontWeight: 750, color: 'var(--brand-dark)' }}>{money(plan.price)}</div>
                                <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>per 100-day term · {plan.sms.toLocaleString('en-KE')} included SMS</p>
                                <button
                                    type="button"
                                    disabled={startingPayment || !sourceProject || !schoolId}
                                    onClick={() => startPayment('subscription', plan.tier)}
                                    style={{
                                        width: '100%',
                                        padding: 11,
                                        border: 0,
                                        borderRadius: 8,
                                        background: plan.color,
                                        color: 'var(--surface)',
                                        fontWeight: 700,
                                        cursor: startingPayment ? 'wait' : 'pointer',
                                    }}
                                >
                                    {startingPayment ? 'Starting…' : `Pay ${money(plan.price)}`}
                                </button>
                            </article>
                        ))}
                    </div>
                </section>

                <section style={{
                    background: 'var(--surface)',
                    borderRadius: 13,
                    boxShadow: 'var(--shadow)',
                    padding: 20,
                    marginBottom: 22,
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 18,
                    flexWrap: 'wrap',
                }}>
                    <div>
                        <h2 style={{ margin: '0 0 7px', color: 'var(--brand-dark)', fontSize: 18 }}>Extra SMS package</h2>
                        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
                            Buy {SMS_BUNDLE_SIZE.toLocaleString('en-KE')} additional SMS for {money(SMS_BUNDLE_PRICE)}.
                            Requires an active subscription.
                        </p>
                    </div>
                    <button
                        type="button"
                        disabled={startingPayment || !activeSubscription}
                        onClick={() => startPayment('sms_bundle')}
                        style={{
                            border: 0,
                            borderRadius: 8,
                            padding: '11px 16px',
                            background: activeSubscription ? 'var(--success)' : 'var(--text-muted)',
                            color: 'var(--surface)',
                            fontWeight: 700,
                            cursor: activeSubscription && !startingPayment ? 'pointer' : 'not-allowed',
                        }}
                    >
                        Buy {money(SMS_BUNDLE_PRICE)}
                    </button>
                </section>

                <section style={{ background: 'var(--surface)', borderRadius: 13, boxShadow: 'var(--shadow)', padding: 20 }}>
                    <h2 style={{ margin: '0 0 14px', color: 'var(--brand-dark)', fontSize: 18 }}>Invoices and payment receipts</h2>
                    {payments.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)' }}>No platform payments recorded for this institution yet.</p>
                    ) : (
                        <div style={{ overflowX: 'auto' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 730 }}>
                                <thead>
                                    <tr>
                                        {['Invoice', 'Item', 'Amount', 'Status', 'M-Pesa receipt', 'Date', 'Documents'].map((title) => (
                                            <th key={title} style={{ textAlign: 'left', padding: 10, borderBottom: '1px solid var(--surface-subtle)', color: 'var(--text-secondary)', fontSize: 12 }}>{title}</th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {payments.map((payment) => (
                                        <tr key={payment.id}>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13 }}>{payment.invoice_number}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13 }}>{paymentDescription(payment)}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13 }}>{money(payment.amount_kes)}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13, textTransform: 'capitalize' }}>{payment.status.replace('_', ' ')}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13 }}>{payment.mpesa_receipt || '—'}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontSize: 13 }}>{dateLabel(payment.created_at)}</td>
                                            <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', whiteSpace: 'nowrap' }}>
                                                <button type="button" onClick={() => downloadPaymentPdf(payment, schoolName, false)} style={{ marginRight: 6 }}>Invoice PDF</button>
                                                {payment.status === 'paid' && (
                                                    <button type="button" onClick={() => downloadPaymentPdf(payment, schoolName, true)}>Receipt PDF</button>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </section>
            </main>
        </Layout>
    );
}
