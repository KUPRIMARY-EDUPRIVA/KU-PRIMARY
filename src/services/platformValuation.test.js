import {
    calculatePlatformMetrics,
    calculateValuation,
    getGrowthRecommendations,
} from './platformValuation';

const now = new Date('2026-12-01T00:00:00.000Z');

test('derives recurring run rate from unexpired paid institutional subscriptions', () => {
    const metrics = calculatePlatformMetrics({
        now,
        schools: [{ source_project: 'ku', school_id: 'school-1' }],
        subscriptions: [
            {
                status: 'active',
                expires_at: '2027-01-01T00:00:00.000Z',
                last_payment_kes: 8500,
            },
            {
                status: 'active',
                expires_at: '2026-11-30T00:00:00.000Z',
                last_payment_kes: 15000,
            },
        ],
        payments: [
            { status: 'paid', amount_kes: 8500, payment_kind: 'subscription', paid_at: now },
            { status: 'pending', amount_kes: 500, payment_kind: 'sms_bundle', paid_at: now },
        ],
        financials: { monthly_operating_expenses_kes: 1000, monthly_cost_of_goods_kes: 500 },
    });

    expect(metrics.registeredInstitutions).toBe(1);
    expect(metrics.payingInstitutions).toBe(1);
    expect(metrics.mrr).toBeCloseTo(8500 * 365 / 100 / 12);
    expect(metrics.totalRevenue).toBe(8500);
    expect(metrics.smsRevenue).toBe(0);
    expect(metrics.netProfit).toBeCloseTo(metrics.mrr - 1500);
});

test('computes ARR multiple scenario, equity, target gap and institution needs', () => {
    const financials = {
        valuation_method: 'arr_multiple',
        arr_multiple_conservative: 3,
        arr_multiple_base: 5,
        arr_multiple_optimistic: 8,
        target_valuation_kes: 1000000000,
        average_monthly_revenue_per_school_kes: 10000,
    };
    const valuation = calculateValuation({
        arr: 240000,
        mrr: 20000,
        cash: 100000,
        liabilities: 50000,
        assets: 300000,
        averageRevenuePerInstitution: 8000,
        payingInstitutions: 10,
    }, financials);

    expect(valuation.enterpriseValue).toBe(1200000);
    expect(valuation.equityValue).toBe(1250000);
    expect(valuation.scenarios.map(({ enterpriseValue }) => enterpriseValue))
        .toEqual([720000, 1200000, 1920000]);
    expect(valuation.requiredArr).toBe(200000000);
    expect(valuation.requiredMrr).toBeCloseTo(16666666.67, 1);
    expect(valuation.requiredInstitutions).toBe(1667);
    expect(valuation.requiredAverageRevenuePerInstitution).toBeCloseTo(1666666.67, 1);
    expect(valuation.estimated).toBe(true);
});

test('keeps negative modeled cash flow from producing a negative DCF valuation', () => {
    const valuation = calculateValuation({
        arr: 0,
        mrr: 100,
        monthlyExpenses: 500,
        monthlyCogs: 200,
        cash: 0,
        liabilities: 300,
        assets: 100,
        averageRevenuePerInstitution: 0,
    }, {
        valuation_method: 'dcf',
        dcf_growth_percent: 10,
        dcf_discount_percent: 20,
        dcf_terminal_growth_percent: 4,
        dcf_forecast_years: 5,
    });

    expect(valuation.enterpriseValue).toBe(0);
    expect(valuation.equityValue).toBe(0);
});

test('does not present missing financial actuals or assumptions as verified zeroes', () => {
    const metrics = calculatePlatformMetrics({});
    const valuation = calculateValuation(metrics);

    expect(metrics.cash).toBeNull();
    expect(metrics.receivables).toBeNull();
    expect(metrics.operatingExpenses).toBeNull();
    expect(metrics.monthlyChurnPercent).toBeNull();
    expect(metrics.cac).toBeNull();
    expect(valuation.equityValue).toBeNull();
});

test('recommendations disclose growth actions based on the calculated gaps', () => {
    const recommendations = getGrowthRecommendations({
        registeredInstitutions: 20,
        payingInstitutions: 5,
        monthlyChurnPercent: 4,
        grossMargin: 0.4,
    }, {
        requiredInstitutions: 100,
    });
    expect(recommendations).toHaveLength(4);
    expect(recommendations[0]).toContain('15 registered institutions');
});

