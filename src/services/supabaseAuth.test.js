import {
    authenticateWithSupabase, chooseActiveMembership, loadUserMemberships
} from './supabaseAuth';

function createSupabaseMock({
    signInResults,
    memberships = [{ source_project: 'ku', school_id: 'school-1', role: 'teacher' }],
    platformMemberships = [],
}) {
    const signOut = jest.fn().mockResolvedValue({ error: null });
    const signInWithPassword = jest.fn();
    signInResults.forEach((result) => signInWithPassword.mockResolvedValueOnce(result));
    const eqUser = jest.fn().mockResolvedValue({ data: memberships, error: null });
    const eqPlatformUser = jest.fn().mockResolvedValue({ data: platformMemberships, error: null });
    const from = jest.fn((table) => ({
        select: jest.fn(() => ({
            eq: table === 'edupriva_platform_admin_memberships' ? eqPlatformUser : eqUser,
        })),
    }));
    return {
        auth: { signInWithPassword, signOut },
        from,
        signInWithPassword,
        signOut,
        eqUser,
        eqPlatformUser,
    };
}

const signedIn = {
    data: {
        user: { id: 'auth-uuid' },
        session: { access_token: 'session-token' },
    },
    error: null,
};

test('uses an existing Supabase password and validates the source membership', async () => {
    const client = createSupabaseMock({ signInResults: [signedIn] });
    const linked = await authenticateWithSupabase({
        client,
        email: 'teacher@example.test',
        password: 'password',
        sourceProject: 'ku',
    });

    expect(linked.user.id).toBe('auth-uuid');
    expect(linked.memberships[0].school_id).toBe('school-1');
    expect(client.from).toHaveBeenCalledWith('edupriva_user_tenant_memberships');
    expect(client.from).toHaveBeenCalledWith('edupriva_platform_admin_memberships');
    expect(client.eqUser).toHaveBeenCalledWith('auth_user_id', 'auth-uuid');
    expect(client.signInWithPassword).toHaveBeenCalledTimes(1);
});

test('allows a platform-admin-only account without a school membership', async () => {
    const client = createSupabaseMock({
        signInResults: [signedIn],
        memberships: [],
        platformMemberships: [{ source_project: 'ku' }],
    });

    const linked = await authenticateWithSupabase({
        client,
        email: 'platform@example.test',
        password: 'password',
    });

    expect(linked.memberships).toEqual([{
        source_project: 'ku',
        school_id: null,
        role: 'super-admin',
        isPlatformAdmin: true,
    }]);
});

test('loads platform-admin and school memberships without conflating the scopes', async () => {
    const client = createSupabaseMock({
        signInResults: [signedIn],
        platformMemberships: [{ source_project: 'ku' }],
    });
    const memberships = await loadUserMemberships(client, 'auth-uuid');
    expect(memberships[0]).toMatchObject({
        source_project: 'ku',
        school_id: null,
        role: 'super-admin',
        isPlatformAdmin: true,
    });
    expect(memberships[1]).toEqual({
        source_project: 'ku',
        school_id: 'school-1',
        role: 'teacher',
    });
});

test('allows an authenticated UUID to load all approved school memberships', async () => {
    const memberships = [
        { source_project: 'ku', school_id: 'school-1', role: 'teacher' },
        { source_project: 'platform', school_id: 'school-2', role: 'admin' },
    ];
    const client = createSupabaseMock({ signInResults: [signedIn], memberships });
    const linked = await authenticateWithSupabase({
        client,
        email: 'teacher@example.test',
        password: 'password',
    });

    expect(linked.memberships).toEqual(memberships);
    expect(client.eqUser).toHaveBeenCalledWith('auth_user_id', 'auth-uuid');
});

test('chooses a saved school only when it is in the authenticated membership list', () => {
    const memberships = [
        { source_project: 'ku', school_id: 'school-1', role: 'teacher' },
        { source_project: 'platform', school_id: 'school-2', role: 'admin' },
    ];
    expect(chooseActiveMembership(memberships, {
        source_project: 'platform',
        school_id: 'school-2',
    })).toEqual(memberships[1]);
    expect(chooseActiveMembership(memberships, {
        source_project: 'ku',
        school_id: 'other-school',
    })).toBeNull();
    expect(chooseActiveMembership([memberships[0]], null)).toEqual(memberships[0]);
});

test('migrates a legacy password only after Supabase rejects the existing credential', async () => {
    const client = createSupabaseMock({
        signInResults: [
            { data: { user: null, session: null }, error: { code: 'invalid_credentials' } },
            signedIn,
        ],
    });
    const migratePassword = jest.fn().mockResolvedValue(undefined);
    await authenticateWithSupabase({
        client,
        email: 'teacher@example.test',
        password: 'legacy-password',
        sourceProject: 'kiwanja',
        migratePassword,
    });

    expect(migratePassword).toHaveBeenCalledWith('teacher@example.test', 'legacy-password', 'kiwanja');
    expect(client.signInWithPassword).toHaveBeenCalledTimes(2);
});

test('does not migrate after unrelated Supabase Auth errors', async () => {
    const client = createSupabaseMock({
        signInResults: [{ data: { user: null, session: null }, error: { code: 'network_error' } }],
    });
    const migratePassword = jest.fn();
    const logError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
        await expect(authenticateWithSupabase({
            client,
            email: 'teacher@example.test',
            password: 'password',
            sourceProject: 'ku',
            migratePassword,
        })).rejects.toMatchObject({ code: 'network_error' });
        expect(migratePassword).not.toHaveBeenCalled();
        expect(logError).toHaveBeenCalledWith(
            '[Supabase Auth] signInWithPassword returned an error',
            { code: 'network_error', status: undefined },
        );
    } finally {
        logError.mockRestore();
    }
});

test('signs out locally when the UUID has no membership in the selected source', async () => {
    const client = createSupabaseMock({ signInResults: [signedIn], memberships: [] });
    await expect(authenticateWithSupabase({
        client,
        email: 'teacher@example.test',
        password: 'password',
    })).rejects.toThrow('No approved school membership');
    expect(client.signOut).toHaveBeenCalledWith({ scope: 'local' });
});
