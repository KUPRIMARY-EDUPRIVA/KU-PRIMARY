import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.REACT_APP_SUPABASE_URL;
const supabaseAnonKey = process.env.REACT_APP_SUPABASE_ANON_KEY;

let client;

export function getSupabaseClient() {
    if (!supabaseUrl && !supabaseAnonKey) return null;
    if (!supabaseUrl || !supabaseAnonKey) {
        throw new Error('Supabase Auth is enabled but its public URL or anon key is missing.');
    }
    if (!client) {
        client = createClient(supabaseUrl, supabaseAnonKey, {
            auth: {
                autoRefreshToken: true,
                persistSession: true,
                detectSessionInUrl: true,
            },
        });
    }
    return client;
}

export async function authenticateWithSupabase({
    client: supabase,
    email,
    password,
}) {
    let result;
    try {
        result = await supabase.auth.signInWithPassword({ email, password });
    } catch (error) {
        console.error('[Supabase Auth] signInWithPassword threw', {
            code: error?.code,
            status: error?.status,
        });
        throw error;
    }
    
    if (result.error) {
        console.error('[Supabase Auth] signInWithPassword returned an error', {
            code: result.error.code,
            status: result.error.status,
        });
        throw result.error;
    }

    const authUserId = result.data?.user?.id;
    const session = result.data?.session;
    if (!authUserId || !session) {
        throw new Error('Supabase Auth returned an incomplete session.');
    }

    let memberships;
    try {
        memberships = await loadUserMemberships(supabase, authUserId);
    } catch (membershipError) {
        await supabase.auth.signOut({ scope: 'local' });
        throw membershipError;
    }
    if (memberships.length === 0) {
        await supabase.auth.signOut({ scope: 'local' });
        throw new Error('No approved school membership exists for this app.');
    }

    return { session, user: result.data.user, memberships };
}

export async function loadUserMemberships(supabase, authUserId) {
    const [schoolResult, platformResult] = await Promise.all([
        supabase
            .from('edupriva_user_tenant_memberships')
            .select('source_project, school_id, role')
            .eq('auth_user_id', authUserId),
        supabase
            .from('edupriva_platform_admin_memberships')
            .select('source_project')
            .eq('auth_user_id', authUserId),
    ]);
    if (schoolResult.error) throw schoolResult.error;
    if (platformResult.error) throw platformResult.error;
    if (!Array.isArray(schoolResult.data) || !Array.isArray(platformResult.data)) {
        throw new Error('Supabase returned an invalid membership list.');
    }

    const platformMemberships = platformResult.data.map(({ source_project: sourceProject }) => ({
        source_project: sourceProject,
        school_id: null,
        role: 'super-admin',
        isPlatformAdmin: true,
    }));
    return [...platformMemberships, ...schoolResult.data];
}

export async function signInToSupabase(email, password) {
    const supabase = getSupabaseClient();
    if (!supabase) return { status: 'not-configured' };
    const signOutResult = await supabase.auth.signOut({ scope: 'local' });
    if (signOutResult.error) throw signOutResult.error;
    const linked = await authenticateWithSupabase({
        client: supabase,
        email,
        password,
    });
    return { status: 'linked', ...linked };
}

export function chooseActiveMembership(memberships, preferred) {
    if (!Array.isArray(memberships) || memberships.length === 0) return null;
    if (preferred?.source_project && preferred?.school_id) {
        const selected = memberships.find((membership) =>
            membership.source_project === preferred.source_project
            && membership.school_id === preferred.school_id
        );
        if (selected) return selected;
    }
    return memberships.length === 1 ? memberships[0] : null;
}
