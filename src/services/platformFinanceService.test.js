import { listPlatformSchools } from './platformFinanceService';

function createSupabaseMock(rows) {
    const query = {
        order: jest.fn(() => query),
        range: jest.fn().mockResolvedValue({ data: rows, error: null }),
    };
    const select = jest.fn(() => query);
    const from = jest.fn(() => ({ select }));
    return { client: { from }, query, select };
}

test('lists and maps platform school documents with their source identifiers', async () => {
    const { client, query, select } = createSupabaseMock([
        {
            source_project: 'ku',
            school_id: 'school-1',
            document: '{"name":"Example School","schoolType":"primary"}',
        },
    ]);

    await expect(listPlatformSchools({ client, userId: 'admin-1' })).resolves.toEqual([
        {
            name: 'Example School',
            schoolType: 'primary',
            id: 'school-1',
            schoolId: 'school-1',
            sourceProject: 'ku',
        },
    ]);
    expect(client.from).toHaveBeenCalledWith('edupriva_schools');
    expect(select).toHaveBeenCalledWith('source_project,school_id,document');
    expect(query.order).toHaveBeenNthCalledWith(1, 'source_project');
    expect(query.order).toHaveBeenNthCalledWith(2, 'school_id');
});

test('rejects school rows with malformed document data', async () => {
    const { client } = createSupabaseMock([
        { source_project: 'ku', school_id: 'school-1', document: null },
    ]);
    await expect(listPlatformSchools({ client, userId: 'admin-1' }))
        .rejects.toThrow('School school-1 contains invalid Supabase document data.');
});

test('requires a signed-in platform administrator', async () => {
    await expect(listPlatformSchools({ client: {}, userId: '' }))
        .rejects.toThrow('A signed-in platform administrator is required.');
});
