const DAYS_PER_TERM = 100;
const DAYS_PER_YEAR = 365;

const numeric = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
};

const dateValue = (value) => {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
};
const hasValue = (value) => value !== null && value !== undefined && value !== '';

export function calculatePlatformMetrics({
    schools = [],
    subscriptions = [],
    payments = [],
    financials = {},
    now = new Date(),
}) {
    const activeSubscriptions = subscriptions.filter((subscription) =>
        subscription.status === 'active'
        && dateValue(subscription.expires_at)?.getTime() > now.getTime()
    );
    const payingInstitutions = activeSubscriptions.length;
    const mrr = activeSubscriptions.reduce((total, subscription) =>
        total + (numeric(subscription.last_payment_kes) * DAYS_PER_YEAR / DAYS_PER_TERM / 12), 0);
    const arr = mrr * 12;

    const paidPayments = payments.filter((payment) => payment.status === 'paid');
    const totalRevenue = paidPayments.reduce((total, payment) => total + numeric(payment.amount_kes), 0);
    const thisMonth = now.getMonth();
    const thisYear = now.getFullYear();
    const monthlyPayments = paidPayments.filter((payment) => {
        const paidAt = dateValue(payment.paid_at);
        return paidAt && paidAt.getMonth() === thisMonth && paidAt.getFullYear() === thisYear;
    });
    const monthlyRevenue = monthlyPayments.reduce((total, payment) => total + numeric(payment.amount_kes), 0);
    const subscriptionRevenue = paidPayments
        .filter((payment) => payment.payment_kind === 'subscription')
        .reduce((total, payment) => total + numeric(payment.amount_kes), 0);
    const smsRevenue = paidPayments
        .filter((payment) => payment.payment_kind === 'sms_bundle')
        .reduce((total, payment) => total + numeric(payment.amount_kes), 0);

    const monthlyExpenses = hasValue(financials.monthly_operating_expenses_kes)
        ? numeric(financials.monthly_operating_expenses_kes)
        : null;
    const monthlyCogs = hasValue(financials.monthly_cost_of_goods_kes)
        ? numeric(financials.monthly_cost_of_goods_kes)
        : null;
    const grossProfit = monthlyCogs === null ? null : mrr - monthlyCogs;
    const netProfit = grossProfit === null || monthlyExpenses === null
        ? null
        : grossProfit - monthlyExpenses;
    const grossMargin = mrr > 0 && grossProfit !== null ? grossProfit / mrr : null;
    const monthlyChurnPercent = hasValue(financials.monthly_churn_percent)
        ? numeric(financials.monthly_churn_percent)
        : null;
    const monthlyChurn = monthlyChurnPercent === null ? null : monthlyChurnPercent / 100;
    const averageRevenuePerInstitution = payingInstitutions > 0 ? mrr / payingInstitutions : 0;
    const cac = hasValue(financials.customer_acquisition_cost_kes)
        ? numeric(financials.customer_acquisition_cost_kes)
        : null;
    const ltv = monthlyChurn !== null && monthlyChurn > 0 && grossMargin !== null
        ? Math.max(averageRevenuePerInstitution * grossMargin / monthlyChurn, 0)
        : null;

    const currentMonthSchools = schools.filter((school) => {
        const createdAt = dateValue(school.document?.createdAt || school.created_at);
        return createdAt
            && createdAt.getMonth() === thisMonth
            && createdAt.getFullYear() === thisYear;
    }).length;
    const previousMonth = new Date(thisYear, thisMonth - 1, 1);
    const priorMonthSchools = schools.filter((school) => {
        const createdAt = dateValue(school.document?.createdAt || school.created_at);
        return createdAt
            && createdAt.getMonth() === previousMonth.getMonth()
            && createdAt.getFullYear() === previousMonth.getFullYear();
    }).length;
    const acquisitionGrowthPercent = priorMonthSchools > 0
        ? ((currentMonthSchools - priorMonthSchools) / priorMonthSchools) * 100
        : null;

    return {
        registeredInstitutions: schools.length,
        payingInstitutions,
        activeSubscriptions,
        mrr,
        arr,
        monthlyRevenue,
        totalRevenue,
        subscriptionRevenue,
        smsRevenue,
        implementationRevenue: numeric(financials.implementation_revenue_kes),
        premiumModulesRevenue: numeric(financials.premium_modules_revenue_kes),
        partnershipRevenue: numeric(financials.partnership_revenue_kes),
        monthlyExpenses,
        monthlyCogs,
        grossProfit,
        grossMargin,
        netProfit,
        operatingExpenses: hasValue(financials.operating_expenses_kes)
            ? numeric(financials.operating_expenses_kes)
            : null,
        assets: hasValue(financials.assets_kes) ? numeric(financials.assets_kes) : null,
        liabilities: hasValue(financials.liabilities_kes) ? numeric(financials.liabilities_kes) : null,
        cash: hasValue(financials.cash_kes) ? numeric(financials.cash_kes) : null,
        receivables: hasValue(financials.accounts_receivable_kes)
            ? numeric(financials.accounts_receivable_kes)
            : null,
        currentMonthSchools,
        acquisitionGrowthPercent,
        averageRevenuePerInstitution,
        monthlyChurnPercent,
        retentionPercent: monthlyChurn === null ? null : (1 - monthlyChurn) * 100,
        cac,
        ltv,
        ltvCacRatio: ltv !== null && cac > 0 ? ltv / cac : null,
    };
}

function discountedCashFlow({ metrics, financials, growthFactor = 1, discountAdjustment = 0 }) {
    const growthPercent = Number(financials.dcf_growth_percent);
    const growth = (Number.isFinite(growthPercent) ? growthPercent / 100 : 0) * growthFactor;
    const discount = Math.min(
        Math.max(numeric(financials.dcf_discount_percent) / 100 + discountAdjustment, 0.001),
        0.99
    );
    const terminalGrowth = numeric(financials.dcf_terminal_growth_percent) / 100;
    const years = Math.min(Math.max(Number(financials.dcf_forecast_years) || 5, 1), 20);
    const annualCashFlow = (metrics.mrr - metrics.monthlyExpenses - metrics.monthlyCogs) * 12;
    let enterpriseValue = 0;
    for (let year = 1; year <= years; year += 1) {
        enterpriseValue += (annualCashFlow * ((1 + growth) ** year)) / ((1 + discount) ** year);
    }

    if (discount > terminalGrowth) {
        const terminalCashFlow = annualCashFlow * ((1 + growth) ** years) * (1 + terminalGrowth);
        enterpriseValue += (
            terminalCashFlow / (discount - terminalGrowth)
        ) / ((1 + discount) ** years);
    }
    return Math.max(enterpriseValue, 0);
}

export function calculateValuation(metrics, financials = {}) {
    const method = financials.valuation_method || 'arr_multiple';
    const target = numeric(financials.target_valuation_kes) || 1000000000;
    const cash = metrics.cash;
    const liabilities = metrics.liabilities;
    const assetEnterpriseValue = metrics.assets !== null && cash !== null
        ? Math.max(metrics.assets - cash, 0)
        : null;

    const calculateEnterpriseValue = (scenario) => {
        if (method === 'asset_based') return assetEnterpriseValue;
        if (method === 'dcf') {
            if (metrics.monthlyExpenses === null || metrics.monthlyCogs === null) return null;
            return discountedCashFlow({
                metrics,
                financials,
                growthFactor: scenario.growthFactor,
                discountAdjustment: scenario.discountAdjustment,
            });
        }
        return metrics.arr * numeric(financials[scenario.multipleField]);
    };

    const scenarioInputs = [
        {
            name: 'Conservative',
            multipleField: 'arr_multiple_conservative',
            growthFactor: 0.6,
            discountAdjustment: 0.05,
        },
        {
            name: 'Base',
            multipleField: 'arr_multiple_base',
            growthFactor: 1,
            discountAdjustment: 0,
        },
        {
            name: 'Optimistic',
            multipleField: 'arr_multiple_optimistic',
            growthFactor: 1.4,
            discountAdjustment: -0.03,
        },
    ];
    const scenarios = scenarioInputs.map((scenario) => {
        const enterpriseValue = calculateEnterpriseValue(scenario);
        return {
            name: scenario.name,
            enterpriseValue,
            equityValue: enterpriseValue === null || cash === null || liabilities === null
                ? null
                : Math.max(enterpriseValue + cash - liabilities, 0),
        };
    });
    const base = scenarios[1];
    const multiple = numeric(financials.arr_multiple_base) || 5;
    const requiredArr = target / multiple;
    const requiredMrr = requiredArr / 12;
    const averageRevenue = numeric(financials.average_monthly_revenue_per_school_kes)
        || metrics.averageRevenuePerInstitution;
    const requiredInstitutions = averageRevenue > 0
        ? Math.ceil(requiredMrr / averageRevenue)
        : null;
    const requiredAverageRevenuePerInstitution = metrics.payingInstitutions > 0
        ? requiredMrr / metrics.payingInstitutions
        : null;

    return {
        method,
        enterpriseValue: base.enterpriseValue,
        equityValue: base.equityValue,
        targetValuation: target,
        valuationGap: base.equityValue === null ? null : Math.max(target - base.equityValue, 0),
        scenarios,
        requiredArr,
        requiredMrr,
        requiredInstitutions,
        requiredAverageRevenuePerInstitution,
        targetDate: financials.target_date || null,
        estimated: true,
    };
}

export function getGrowthRecommendations(metrics, valuation) {
    const recommendations = [];
    if (metrics.payingInstitutions < metrics.registeredInstitutions) {
        recommendations.push(
            `Convert ${metrics.registeredInstitutions - metrics.payingInstitutions} registered institutions to paid plans.`
        );
    }
    if (metrics.monthlyChurnPercent !== null && metrics.monthlyChurnPercent > 3) {
        recommendations.push('Prioritize renewal outreach and onboarding to reduce monthly churn below 3%.');
    }
    if (metrics.grossMargin !== null && metrics.grossMargin < 0.6) {
        recommendations.push('Review delivery costs and plan pricing to improve gross margin toward 60%.');
    }
    if (valuation.requiredInstitutions !== null
        && valuation.requiredInstitutions > metrics.payingInstitutions) {
        recommendations.push(
            `Plan for approximately ${valuation.requiredInstitutions} paying institutions at the current average revenue per institution.`
        );
    }
    if (recommendations.length === 0) {
        recommendations.push('Maintain retention and update financial actuals regularly to keep projections grounded.');
    }
    return recommendations;
}

