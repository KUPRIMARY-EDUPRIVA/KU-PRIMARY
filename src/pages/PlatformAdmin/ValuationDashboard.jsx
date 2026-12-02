import React, { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import Layout from '../../components/Layout/Layout';
import LoadingSpinner from '../../components/Common/LoadingSpinner';
import { showAppNotice } from '../../utils/appNotice';
import {
    getPlatformFinanceData,
    saveCompanyFinancials,
    saveValuationSnapshot,
} from '../../services/platformFinanceService';
import {
    calculatePlatformMetrics,
    calculateValuation,
    getGrowthRecommendations,
} from '../../services/platformValuation';

const ACTUAL_FIELDS = [
    ['cash_kes', 'Cash balance (KES)'],
    ['accounts_receivable_kes', 'Outstanding receivables (KES)'],
    ['assets_kes', 'Total assets (KES)'],
    ['liabilities_kes', 'Liabilities / debt (KES)'],
    ['operating_expenses_kes', 'Total operating expenses to date (KES)'],
    ['monthly_operating_expenses_kes', 'Monthly operating expenses (KES)'],
    ['monthly_cost_of_goods_kes', 'Monthly cost of goods / delivery (KES)'],
    ['monthly_cost_of_goods_kes', 'Monthly cost of goods / delivery (KES)'],
    ['implementation_revenue_kes', 'Implementation revenue (KES)'],
    ['premium_modules_revenue_kes', 'Premium modules revenue (KES)'],
    ['partnership_revenue_kes', 'Partnership revenue (KES)'],
];

const ASSUMPTION_FIELDS = [
    ['customer_acquisition_cost_kes', 'Customer acquisition cost (KES)'],
    ['monthly_churn_percent', 'Monthly churn (%)'],
    ['average_monthly_revenue_per_school_kes', 'Average monthly revenue per school (KES)'],
    ['founder_ownership_percent', 'Founder ownership (%)'],
    ['investor_equity_percent', 'Investor equity (%)'],
    ['arr_multiple_conservative', 'Conservative ARR multiple'],
    ['arr_multiple_base', 'Base ARR multiple'],
    ['arr_multiple_optimistic', 'Optimistic ARR multiple'],
    ['dcf_growth_percent', 'DCF annual growth (%)'],
    ['dcf_discount_percent', 'DCF discount rate (%)'],
    ['dcf_terminal_growth_percent', 'DCF terminal growth (%)'],
    ['dcf_forecast_years', 'DCF forecast years'],
];

const formatKes = (value) => value === null || value === undefined
    ? 'Not entered'
    : `KES ${Math.round(Number(value) || 0).toLocaleString('en-KE')}`;
const displayPercent = (value) => Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
const ownershipPercent = (value) => value === null || value === undefined || value === ''
    ? 'Not entered'
    : displayPercent(Number(value));

function MetricCard({ label, value, detail, icon }) {
    return (
        <div style={{
            background: 'var(--surface)',
            borderRadius: 12,
            padding: 18,
            boxShadow: 'var(--shadow)',
            minWidth: 0,
        }}>
            <div style={{ color: 'var(--text-secondary)', fontSize: 12, textTransform: 'uppercase', fontWeight: 700 }}>
                <i className={`fas ${icon}`} style={{ color: 'var(--brand-primary)', marginRight: 7 }} />
                {label}
            </div>
            <div style={{ color: 'var(--brand-dark)', fontSize: 24, fontWeight: 750, marginTop: 9, overflowWrap: 'anywhere' }}>
                {value}
            </div>
            {detail && <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 6 }}>{detail}</div>}
        </div>
    );
}

function NumberField({ name, label, value, onChange, suffix }) {
    const requiredFields = new Set([
        'target_valuation_kes',
        'arr_multiple_conservative',
        'arr_multiple_base',
        'arr_multiple_optimistic',
        'dcf_growth_percent',
        'dcf_discount_percent',
        'dcf_terminal_growth_percent',
        'dcf_forecast_years',
    ]);
    const min = name === 'dcf_growth_percent' ? -90
        : name === 'dcf_terminal_growth_percent' ? -10
            : name.includes('multiple') ? '0.1'
                : name === 'target_valuation_kes' ? '1' : '0';
    const max = ['dcf_growth_percent', 'dcf_discount_percent', 'dcf_terminal_growth_percent'].includes(name)
        ? name === 'dcf_growth_percent' ? 500 : name === 'dcf_discount_percent' ? 100 : 50
        : name.includes('percent') ? 100
            : name === 'dcf_forecast_years' ? 20 : undefined;
    return (
        <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>
            {label}
            <div style={{ position: 'relative', marginTop: 6 }}>
                <input
                    type="number"
                    min={min}
                    max={max}
                    step={name.includes('percent') || name.includes('multiple') ? '0.1' : '1'}
                    required={requiredFields.has(name)}
                    value={value ?? ''}
                    onChange={(event) => onChange(name, event.target.value)}
                    style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        border: '1px solid var(--border)',
                        borderRadius: 8,
                        padding: '10px 12px',
                        paddingRight: suffix ? 48 : 12,
                        fontSize: 14,
                    }}
                />
                {suffix && (
                    <span style={{
                        position: 'absolute',
                        right: 12,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: 'var(--text-secondary)',
                    }}>{suffix}</span>
                )}
            </div>
        </label>
    );
}

function Section({ title, description, children }) {
    return (
        <section style={{
            background: 'var(--surface)',
            borderRadius: 14,
            padding: 22,
            boxShadow: 'var(--shadow)',
            marginBottom: 22,
        }}>
            <h2 style={{ margin: 0, color: 'var(--brand-dark)', fontSize: 18 }}>{title}</h2>
            {description && <p style={{ margin: '7px 0 18px', color: 'var(--text-secondary)', fontSize: 13 }}>{description}</p>}
            {children}
        </section>
    );
}

export default function ValuationDashboard() {
    const { currentUser } = useAuth();
    const [data, setData] = useState(null);
    const [financials, setFinancials] = useState(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    const loadData = async () => {
        setLoading(true);
        setError('');
        try {
            const result = await getPlatformFinanceData({ userId: currentUser?.uid });
            setData(result);
            setFinancials(result.financials);
        } catch (loadError) {
            console.error('Platform valuation data load failed:', loadError);
            setError(loadError.message || 'Could not load platform finance data.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let mounted = true;
        const run = async () => {
            try {
                const result = await getPlatformFinanceData({ userId: currentUser?.uid });
                if (!mounted) return;
                setData(result);
                setFinancials(result.financials);
                setError('');
            } catch (loadError) {
                if (!mounted) return;
                console.error('Platform valuation data load failed:', loadError);
                setError(loadError.message || 'Could not load platform finance data.');
            } finally {
                if (mounted) setLoading(false);
            }
        };
        run();
        return () => { mounted = false; };
    }, [currentUser?.uid]);

    const metrics = useMemo(() => data && financials
        ? calculatePlatformMetrics({
            schools: data.schools,
            subscriptions: data.subscriptions,
            payments: data.payments,
            financials,
        })
        : null, [data, financials]);
    const valuation = useMemo(() => metrics && financials
        ? calculateValuation(metrics, financials)
        : null, [metrics, financials]);
    const recommendations = useMemo(() => metrics && valuation
        ? getGrowthRecommendations(metrics, valuation)
        : [], [metrics, valuation]);
    const previousEquityValue = Number(data?.history?.[0]?.equity_value_kes);
    const valuationGrowthPercent = valuation?.equityValue !== null
        && Number.isFinite(previousEquityValue)
        && previousEquityValue > 0
        ? ((valuation.equityValue - previousEquityValue) / previousEquityValue) * 100
        : null;
    const missingActualFields = financials
        ? ACTUAL_FIELDS.filter(([name]) => financials[name] === null || financials[name] === undefined || financials[name] === '')
            .map(([, label]) => label)
        : [];

    const handleFieldChange = (name, value) => {
        setFinancials((current) => ({
            ...current,
            [name]: name === 'target_date' || name === 'valuation_method'
                ? value
                : value === '' ? '' : Number(value),
        }));
    };

    const handleSave = async (event) => {
        event.preventDefault();
        setSaving(true);
        try {
            const saved = await saveCompanyFinancials({
                userId: currentUser?.uid,
                financials,
            });
            setFinancials(saved);
            setData((current) => ({ ...current, financials: saved }));
            showAppNotice('Company actuals and valuation assumptions saved.', 'success');
        } catch (saveError) {
            console.error('Platform finance save failed:', saveError);
            showAppNotice(saveError.message || 'Could not save company finance data.', 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleRecordSnapshot = async () => {
        setSaving(true);
        try {
            const snapshot = await saveValuationSnapshot({
                userId: currentUser?.uid,
                valuation,
                metrics,
                financials,
            });
            setData((current) => ({
                ...current,
                history: [snapshot, ...current.history].slice(0, 100),
            }));
            showAppNotice('Modelled valuation snapshot recorded.', 'success');
        } catch (saveError) {
            console.error('Valuation snapshot save failed:', saveError);
            showAppNotice(saveError.message || 'Could not record valuation history.', 'error');
        } finally {
            setSaving(false);
        }
    };

    if (loading) return <LoadingSpinner fullScreen text="Loading company growth data..." />;

    const fieldGrid = {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
        gap: 14,
    };
    const buttonStyle = {
        border: 0,
        borderRadius: 8,
        padding: '10px 15px',
        background: 'var(--brand-primary)',
        color: 'var(--surface)',
        fontWeight: 700,
        cursor: saving ? 'wait' : 'pointer',
    };

    return (
        <Layout title="Corporate Growth & Valuation">
            <main style={{ maxWidth: 1300, margin: '0 auto', padding: '8px 0 35px' }}>
                <header style={{
                    background: 'linear-gradient(120deg, var(--navy-800), var(--brand-primary))',
                    borderRadius: 16,
                    padding: '26px 28px',
                    color: 'var(--surface)',
                    marginBottom: 22,
                }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                        <div>
                            <h1 style={{ margin: 0, fontSize: 25 }}>Corporate Growth & Valuation</h1>
                            <p style={{ margin: '9px 0 0', opacity: 0.88 }}>
                                EduPriva Technologies · KES · Platform Super Administrator
                            </p>
                        </div>
                        <span style={{
                            alignSelf: 'flex-start',
                            background: 'color-mix(in srgb, var(--surface) 16%, transparent)',
                            borderRadius: 30,
                            padding: '8px 12px',
                            fontSize: 12,
                            fontWeight: 700,
                        }}>
                            MODELLED ESTIMATE — NOT INDEPENDENTLY VERIFIED
                        </span>
                    </div>
                </header>

                {missingActualFields.length > 0 && (
                    <div role="status" style={{
                        background: 'var(--surface-subtle)',
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        color: 'var(--warning)',
                        padding: 14,
                        marginBottom: 20,
                        fontSize: 13,
                    }}>
                        Financial actuals not entered: {missingActualFields.join(', ')}. These are shown as “Not entered” and are excluded from some valuation calculations.
                    </div>
                )}

                {error && (
                    <div role="alert" style={{
                        background: 'var(--surface)',
                        color: 'var(--danger)',
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        padding: 16,
                        marginBottom: 20,
                    }}>
                        <strong>Valuation data unavailable.</strong> {error}
                        {error.includes('Phase 8') && (
                            <p style={{ marginBottom: 0 }}>
                                Apply <code>migration/phase-8/platform-finance-valuation.sql</code> in the Supabase SQL Editor.
                            </p>
                        )}
                        <button type="button" onClick={loadData} style={{ ...buttonStyle, marginTop: 10 }}>
                            Retry
                        </button>
                    </div>
                )}

                {!error && metrics && valuation && (
                    <>
                        <div style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                            gap: 14,
                            marginBottom: 22,
                        }}>
                            <MetricCard label="Estimated enterprise value" value={formatKes(valuation.enterpriseValue)} detail="Selected methodology · base case" icon="fa-building" />
                            <MetricCard label="Estimated equity value" value={formatKes(valuation.equityValue)} detail="Enterprise value + cash − liabilities" icon="fa-chart-line" />
                            <MetricCard label="MRR run rate" value={formatKes(metrics.mrr)} detail={`${metrics.payingInstitutions} currently paying institutions` } icon="fa-sync-alt" />
                            <MetricCard label="ARR run rate" value={formatKes(metrics.arr)} detail="Derived from active 100-day subscriptions" icon="fa-calendar-alt" />
                            <MetricCard label="Registered institutions" value={metrics.registeredInstitutions.toLocaleString('en-KE')} detail={`${metrics.payingInstitutions.toLocaleString('en-KE')} paid and unexpired`} icon="fa-school" />
                            <MetricCard label="Cash balance" value={formatKes(metrics.cash)} detail="Administrator-entered actual" icon="fa-wallet" />
                            <MetricCard label="Outstanding receivables" value={formatKes(metrics.receivables)} detail="Administrator-entered actual" icon="fa-file-invoice" />
                            <MetricCard label="Total assets" value={formatKes(metrics.assets)} detail="Administrator-entered actual" icon="fa-landmark" />
                            <MetricCard label="Liabilities" value={formatKes(metrics.liabilities)} detail="Administrator-entered actual" icon="fa-file-invoice-dollar" />
                            <MetricCard label="Realized platform revenue" value={formatKes(metrics.totalRevenue)} detail={`${formatKes(metrics.monthlyRevenue)} collected this month`} icon="fa-coins" />
                            <MetricCard label="Monthly operating expenses" value={formatKes(metrics.monthlyExpenses)} detail="Administrator-entered actual" icon="fa-receipt" />
                            <MetricCard label="Total operating expenses" value={formatKes(metrics.operatingExpenses)} detail="Administrator-entered actual to date" icon="fa-receipt" />
                            <MetricCard label="Gross profit / margin" value={formatKes(metrics.grossProfit)} detail={metrics.grossMargin === null ? 'Enter monthly COGS and collect subscription data' : displayPercent(metrics.grossMargin * 100)} icon="fa-chart-area" />
                            <MetricCard label="Estimated monthly net profit" value={formatKes(metrics.netProfit)} detail="MRR run rate less COGS and operating expenses" icon="fa-money-bill-wave" />
                            <MetricCard label="Customer acquisition" value={`${metrics.currentMonthSchools} new schools`} detail={metrics.acquisitionGrowthPercent === null ? 'Prior-month comparison unavailable' : `${displayPercent(metrics.acquisitionGrowthPercent)} vs. prior month`} icon="fa-user-plus" />
                            <MetricCard label="Churn / retention" value={`${displayPercent(metrics.monthlyChurnPercent)} / ${displayPercent(metrics.retentionPercent)}`} detail="Administrator-entered monthly churn assumption" icon="fa-heartbeat" />
                            <MetricCard label="ARPI / CAC" value={`${formatKes(metrics.averageRevenuePerInstitution)} / ${formatKes(metrics.cac)}`} detail="Monthly average revenue per paying school / acquisition cost" icon="fa-users" />
                            <MetricCard label="LTV / CAC" value={metrics.ltvCacRatio === null ? '—' : `${metrics.ltvCacRatio.toFixed(2)}×`} detail={metrics.ltv === null ? 'Set churn to estimate LTV' : `Estimated LTV ${formatKes(metrics.ltv)}`} icon="fa-balance-scale" />
                            <MetricCard label="Founder / investor equity" value={`${ownershipPercent(financials.founder_ownership_percent)} / ${ownershipPercent(financials.investor_equity_percent)}`} detail="Administrator-entered ownership split" icon="fa-handshake" />
                            <MetricCard label="Modelled valuation change" value={displayPercent(valuationGrowthPercent)} detail="Compared with the latest saved valuation snapshot" icon="fa-arrow-trend-up" />
                        </div>

                        <Section title="Revenue mix" description="Platform payment totals are realized receipts; other categories are administrator-entered lifetime figures.">
                            <div style={fieldGrid}>
                                <MetricCard label="Subscription receipts" value={formatKes(metrics.subscriptionRevenue)} icon="fa-school" />
                                <MetricCard label="SMS package receipts" value={formatKes(metrics.smsRevenue)} icon="fa-comment-sms" />
                                <MetricCard label="Implementation revenue" value={formatKes(metrics.implementationRevenue)} detail="Admin-entered actual" icon="fa-screwdriver-wrench" />
                                <MetricCard label="Premium module revenue" value={formatKes(metrics.premiumModulesRevenue)} detail="Admin-entered actual" icon="fa-cubes" />
                                <MetricCard label="Partnership revenue" value={formatKes(metrics.partnershipRevenue)} detail="Admin-entered actual" icon="fa-handshake" />
                            </div>
                        </Section>

                        <Section
                            title="Valuation target planner"
                            description="Target requirements use the base ARR multiple and current average monthly revenue per paying institution."
                        >
                            <div style={{ ...fieldGrid, alignItems: 'end', marginBottom: 18 }}>
                                <NumberField
                                    name="target_valuation_kes"
                                    label="Desired company valuation (KES)"
                                    value={financials.target_valuation_kes}
                                    onChange={handleFieldChange}
                                />
                                <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>
                                    Target achievement date
                                    <input
                                        type="date"
                                        value={financials.target_date || ''}
                                        onChange={(event) => handleFieldChange('target_date', event.target.value)}
                                        style={{ width: '100%', boxSizing: 'border-box', marginTop: 6, padding: 10, border: '1px solid var(--surface-muted)', borderRadius: 8 }}
                                    />
                                </label>
                                <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>
                                    Valuation methodology
                                    <select
                                        value={financials.valuation_method}
                                        onChange={(event) => handleFieldChange('valuation_method', event.target.value)}
                                        style={{ width: '100%', boxSizing: 'border-box', marginTop: 6, padding: 10, border: '1px solid var(--surface-muted)', borderRadius: 8 }}
                                    >
                                        <option value="arr_multiple">ARR / revenue multiple</option>
                                        <option value="dcf">Discounted cash flow</option>
                                        <option value="asset_based">Asset-based</option>
                                    </select>
                                </label>
                            </div>
                            <div style={{ ...fieldGrid, marginBottom: 18 }}>
                                <MetricCard label="Equity value gap" value={formatKes(valuation.valuationGap)} detail="Requires entered cash and liabilities" icon="fa-bullseye" />
                                <MetricCard label="Required ARR" value={formatKes(valuation.requiredArr)} detail="At the base ARR multiple" icon="fa-chart-bar" />
                                <MetricCard label="Required MRR" value={formatKes(valuation.requiredMrr)} detail="Required ARR divided by 12" icon="fa-calendar" />
                                <MetricCard label="Paying institutions needed" value={valuation.requiredInstitutions === null ? 'Set ARPI' : valuation.requiredInstitutions.toLocaleString('en-KE')} detail={`Current paying: ${metrics.payingInstitutions}`} icon="fa-school" />
                                <MetricCard label="Required average revenue / school" value={formatKes(valuation.requiredAverageRevenuePerInstitution)} detail="Monthly MRR needed at the current paying institution count" icon="fa-chart-line" />
                            </div>
                            <div style={{ overflowX: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 500 }}>
                                    <thead>
                                        <tr>
                                            {['Scenario', 'Enterprise value', 'Equity value'].map((title) => (
                                                <th key={title} style={{ textAlign: 'left', padding: 10, borderBottom: '1px solid var(--surface-subtle)', color: 'var(--text-secondary)' }}>{title}</th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {valuation.scenarios.map((scenario) => (
                                            <tr key={scenario.name}>
                                                <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)', fontWeight: 700 }}>{scenario.name}</td>
                                                <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(scenario.enterpriseValue)}</td>
                                                <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(scenario.equityValue)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {valuation.targetDate && (
                                <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: '12px 0 0' }}>
                                    Target date: {new Date(`${valuation.targetDate}T00:00:00`).toLocaleDateString('en-KE')}
                                </p>
                            )}
                        </Section>

                        <form onSubmit={handleSave}>
                            <Section
                                title="Financial actuals"
                                description="Administrator-entered figures. Update from source records; blank/zero values are not represented as audited statements."
                            >
                                <div style={fieldGrid}>
                                    {ACTUAL_FIELDS.map(([name, label]) => (
                                        <NumberField
                                            key={name}
                                            name={name}
                                            label={label}
                                            value={financials[name]}
                                            onChange={handleFieldChange}
                                            suffix={name.endsWith('_percent') ? '%' : undefined}
                                        />
                                    ))}
                                </div>
                                <div style={{ marginTop: 15, padding: 12, borderRadius: 8, background: 'var(--surface)', color: 'var(--text-secondary)', fontSize: 13 }}>
                                    Revenue collected from platform payments: subscriptions {formatKes(metrics.subscriptionRevenue)} · SMS bundles {formatKes(metrics.smsRevenue)}. Implementation, module, and partnership values above are entered separately.
                                </div>
                            </Section>

                            <Section
                                title="Ownership and valuation assumptions"
                                description="These are editable modelling inputs, not independently verified market facts."
                            >
                                <div style={fieldGrid}>
                                    {ASSUMPTION_FIELDS.map(([name, label]) => (
                                        <NumberField
                                            key={name}
                                            name={name}
                                            label={label}
                                            value={financials[name]}
                                            onChange={handleFieldChange}
                                            suffix={name.includes('percent') ? '%' : undefined}
                                        />
                                    ))}
                                </div>
                            </Section>

                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap', marginBottom: 22 }}>
                                <button type="submit" disabled={saving} style={buttonStyle}>
                                    <i className="fas fa-save" /> {saving ? 'Saving…' : 'Save actuals and assumptions'}
                                </button>
                                <button
                                    type="button"
                                    disabled={saving || valuation.enterpriseValue === null || valuation.equityValue === null}
                                    onClick={handleRecordSnapshot}
                                    title={valuation.enterpriseValue === null || valuation.equityValue === null ? 'Enter the actuals required by the selected valuation method before recording a snapshot.' : undefined}
                                    style={{ ...buttonStyle, background: 'var(--success)' }}
                                >
                                    <i className="fas fa-camera" /> Record valuation snapshot
                                </button>
                            </div>
                        </form>

                        <Section title="Growth intelligence" description="Action recommendations are generated from current performance and the chosen target assumptions.">
                            <ul style={{ margin: 0, paddingLeft: 21, color: 'var(--text-secondary)', lineHeight: 1.8 }}>
                                {recommendations.map((recommendation) => <li key={recommendation}>{recommendation}</li>)}
                            </ul>
                            <div style={{ marginTop: 16, padding: 14, background: 'var(--surface-subtle)', border: '1px solid var(--warning)', borderRadius: 9, color: 'var(--warning)', fontSize: 13 }}>
                                Valuations and growth projections on this page are administrator-configured estimates. They are not audited, independently verified, investment advice, or a formal company valuation.
                            </div>
                        </Section>

                        <Section title="Valuation history" description="Only snapshots explicitly recorded by an administrator appear here.">
                            {data.history.length === 0 ? (
                                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>No valuation snapshots recorded yet.</p>
                            ) : (
                                <div style={{ overflowX: 'auto' }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 600 }}>
                                        <thead>
                                            <tr>
                                                {['Recorded', 'Method', 'Enterprise value', 'Equity value', 'MRR', 'ARR'].map((title) => (
                                                    <th key={title} style={{ textAlign: 'left', padding: 10, borderBottom: '1px solid var(--surface-subtle)', color: 'var(--text-secondary)' }}>{title}</th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {data.history.map((entry) => (
                                                <tr key={entry.id}>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{new Date(entry.recorded_at).toLocaleDateString('en-KE')}</td>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{entry.valuation_method.replace('_', ' ')}</td>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(entry.enterprise_value_kes)}</td>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(entry.equity_value_kes)}</td>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(entry.mrr_kes)}</td>
                                                    <td style={{ padding: 10, borderBottom: '1px solid var(--surface-subtle)' }}>{formatKes(entry.arr_kes)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </Section>
                    </>
                )}
            </main>
        </Layout>
    );
}

