import { getSupabaseClient } from './supabaseAuth';

const PAGE_SIZE = 1000;
const MAX_ROWS = 20000;

function getClient(client) {
    const supabase = client || getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured for platform finance.');
    return supabase;
}

function throwMissingFinanceMigration(error) {
    if (['PGRST205', '42P01'].includes(error?.code)) {
        throw new Error('Platform finance migration is not applied. Apply Phase 8 SQL first.');
    }
    throw error;
}

async function listAllRows(client, table, columns, configureQuery = (query) => query) {
    const rows = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
        const { data, error } = await configureQuery(
            client.from(table).select(columns)
        ).range(offset, offset + PAGE_SIZE - 1);
        if (error) throw error;
        if (!Array.isArray(data)) throw new Error(`Supabase returned invalid ${table} data.`);
        rows.push(...data);
        if (data.length < PAGE_SIZE) return rows;
    }
    throw new Error(`${table} exceeds the ${MAX_ROWS} record platform dashboard limit.`);
}

export async function getPlatformFinanceData({ client, userId }) {
    if (!userId) throw new Error('A signed-in platform administrator is required.');
    const supabase = getClient(client);
    let result;
    try {
        result = await Promise.all([
            supabase
                .from('edupriva_company_financials')
                .select('*')
                .eq('id', 1)
                .maybeSingle(),
            listAllRows(supabase, 'edupriva_schools', 'source_project,school_id,document'),
            listAllRows(supabase, 'edupriva_platform_subscriptions', '*'),
            listAllRows(supabase, 'edupriva_platform_payments', '*'),
            supabase
                .from('edupriva_valuation_history')
                .select('*')
                .order('recorded_at', { ascending: false })
                .limit(100),
        ]);
    } catch (error) {
        throwMissingFinanceMigration(error);
    }
    const [financialResult, schools, subscriptions, payments, historyResult] = result;

    if (financialResult.error) throwMissingFinanceMigration(financialResult.error);
    if (historyResult.error) throwMissingFinanceMigration(historyResult.error);
    if (!financialResult.data) {
        throw new Error('Platform finance migration is not applied. Apply Phase 8 SQL first.');
    }
    return {
        financials: financialResult.data,
        schools,
        subscriptions,
        payments,
        history: historyResult.data || [],
    };
}

export async function listPlatformSchools({ client, userId }) {
    if (!userId) throw new Error('A signed-in platform administrator is required.');
    const supabase = getClient(client);
    let rows;
    try {
        rows = await listAllRows(
            supabase,
            'edupriva_schools',
            'source_project,school_id,document',
            (query) => query.order('source_project').order('school_id')
        );
    } catch (error) {
        throwMissingFinanceMigration(error);
    }

    return rows.map((row) => {
        let document = row.document;
        if (typeof document === 'string') {
            try {
                document = JSON.parse(document);
            } catch {
                throw new Error(`School ${row.school_id} contains invalid Supabase document data.`);
            }
        }
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
            throw new Error(`School ${row.school_id} contains invalid Supabase document data.`);
        }
        return {
            ...document,
            id: row.school_id,
            schoolId: row.school_id,
            sourceProject: row.source_project,
        };
    });
}

export async function saveCompanyFinancials({ client, userId, financials }) {
    if (!userId) throw new Error('A signed-in platform administrator is required.');
    if (!Number.isFinite(Number(financials?.target_valuation_kes))
        || Number(financials.target_valuation_kes) <= 0) {
        throw new Error('Enter a target valuation greater than zero.');
    }
    const supabase = getClient(client);
    const values = Object.fromEntries(
        Object.entries(financials).map(([key, value]) => [key, value === '' ? null : value])
    );
    const { data, error } = await supabase
        .from('edupriva_company_financials')
        .update({
            ...values,
            id: 1,
            updated_by: userId,
            updated_at: new Date().toISOString(),
        })
        .eq('id', 1)
        .select('*')
        .single();
    if (error) throw error;
    return data;
}

export async function saveValuationSnapshot({
    client,
    userId,
    valuation,
    metrics,
    financials,
}) {
    if (!userId) throw new Error('A signed-in platform administrator is required.');
    const supabase = getClient(client);
    const { data, error } = await supabase
        .from('edupriva_valuation_history')
        .insert({
            valuation_method: valuation.method,
            enterprise_value_kes: valuation.enterpriseValue,
            equity_value_kes: valuation.equityValue,
            mrr_kes: metrics.mrr,
            arr_kes: metrics.arr,
            recorded_by: userId,
            model_snapshot: {
                kind: 'administrator_model_estimate',
                scenario: 'base',
                target_valuation_kes: financials.target_valuation_kes,
                actuals: {
                    cash_kes: financials.cash_kes,
                    accounts_receivable_kes: financials.accounts_receivable_kes,
                    assets_kes: financials.assets_kes,
                    liabilities_kes: financials.liabilities_kes,
                    operating_expenses_kes: financials.operating_expenses_kes,
                    monthly_operating_expenses_kes: financials.monthly_operating_expenses_kes,
                    monthly_cost_of_goods_kes: financials.monthly_cost_of_goods_kes,
                },
                assumptions: {
                    arr_multiple_base: financials.arr_multiple_base,
                    dcf_growth_percent: financials.dcf_growth_percent,
                    dcf_discount_percent: financials.dcf_discount_percent,
                    dcf_terminal_growth_percent: financials.dcf_terminal_growth_percent,
                    dcf_forecast_years: financials.dcf_forecast_years,
                },
                paying_institutions: metrics.payingInstitutions,
            },
        })
        .select('*')
        .single();
    if (error) throw error;
    return data;
}

export async function getSchoolPlatformBilling({ client, sourceProject, schoolId }) {
    if (!sourceProject || !schoolId) throw new Error('An active school membership is required.');
    const supabase = getClient(client);
    let result;
    try {
        result = await Promise.all([
            supabase
                .from('edupriva_platform_subscriptions')
                .select('*')
                .eq('source_project', sourceProject)
                .eq('school_id', schoolId)
                .maybeSingle(),
            supabase
                .from('edupriva_platform_payments')
                .select('*')
                .eq('source_project', sourceProject)
                .eq('school_id', schoolId)
                .order('created_at', { ascending: false })
                .limit(50),
        ]);
    } catch (error) {
        throwMissingFinanceMigration(error);
    }
    const [subscriptionResult, paymentsResult] = result;
    if (subscriptionResult.error) throwMissingFinanceMigration(subscriptionResult.error);
    if (paymentsResult.error) throwMissingFinanceMigration(paymentsResult.error);
    return {
        subscription: subscriptionResult.data || null,
        payments: paymentsResult.data || [],
    };
}

