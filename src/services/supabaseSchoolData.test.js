import {
    countImportedRecords,
    getSupabaseAttendanceContext,
    getSupabaseClassTeacherClasses,
    getImportedSchool,
    listImportedRecords,
    listImportedStudents,
} from './supabaseSchoolData';

function createClient({ data = [] } = {}) {
    const builder = {};
    builder.from = jest.fn(() => builder);
    builder.select = jest.fn(() => builder);
    builder.eq = jest.fn(() => builder);
    builder.filter = jest.fn(() => builder);
    builder.range = jest.fn().mockResolvedValue({ data, error: null });
    builder.maybeSingle = jest.fn().mockResolvedValue({ data: data[0] || null, error: null });
    return {
        client: {
            from: jest.fn(() => builder),
            rpc: jest.fn().mockResolvedValue({ data: null, error: null }),
        },
        builder,
    };
}

test('reads the school document only within the selected provenance and school', async () => {
    const { client, builder } = createClient({
        data: [{
            firestore_id: 'firestore-school-id',
            school_id: 'global-school-id',
            document: { name: 'School' },
        }],
    });

    const school = await getImportedSchool({
        client,
        sourceProject: 'platform',
        schoolId: 'global-school-id',
    });

    expect(client.from).toHaveBeenCalledWith('edupriva_schools');
    expect(builder.eq).toHaveBeenCalledWith('source_project', 'platform');
    expect(builder.eq).toHaveBeenCalledWith('school_id', 'global-school-id');
    expect(school).toMatchObject({
        id: 'global-school-id',
        firestoreId: 'firestore-school-id',
        name: 'School',
    });
});

test('gets a restricted attendance context and class-teacher assignments through RPCs', async () => {
    const { client } = createClient();
    client.rpc
        .mockResolvedValueOnce({ data: { id: 'school-1', name: 'School' }, error: null })
        .mockResolvedValueOnce({ data: ['Grade 4'], error: null });

    await expect(getSupabaseAttendanceContext({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
    })).resolves.toEqual({ id: 'school-1', name: 'School' });
    await expect(getSupabaseClassTeacherClasses({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
    })).resolves.toEqual(['Grade 4']);
    expect(client.rpc).toHaveBeenNthCalledWith(1, 'edupriva_attendance_context', {
        p_source_project: 'ku',
        p_school_id: 'school-1',
    });
    expect(client.rpc).toHaveBeenNthCalledWith(2, 'edupriva_my_class_teacher_classes', {
        p_source_project: 'ku',
        p_school_id: 'school-1',
    });
});

test('loads roster records with server-side school, class, and level filters', async () => {
    const { client, builder } = createClient({
        data: [{
            firestore_id: 'student-1',
            school_id: 'school-1',
            document: { firstName: 'Ada', class: 'Grade 4', level: 'primary' },
        }],
    });

    const students = await listImportedStudents({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        cls: 'Grade 4',
        level: 'primary',
    });

    expect(client.from).toHaveBeenCalledWith('edupriva_students');
    expect(builder.eq).toHaveBeenCalledWith('source_project', 'ku');
    expect(builder.eq).toHaveBeenCalledWith('school_id', 'school-1');
    expect(builder.filter).toHaveBeenCalledWith('document->>class', 'eq', 'Grade 4');
    expect(builder.filter).toHaveBeenCalledWith('document->>level', 'eq', 'primary');
    expect(students[0]).toMatchObject({ id: 'student-1', firstName: 'Ada', schoolId: 'school-1' });
});

test('counts only allowed imported dashboard relations by school', async () => {
    const eqSchool = jest.fn().mockResolvedValue({ count: 12, error: null });
    const eqSource = jest.fn(() => ({ eq: eqSchool }));
    const select = jest.fn(() => ({ eq: eqSource }));
    const client = { from: jest.fn(() => ({ select })) };

    await expect(countImportedRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        collectionName: 'students',
    })).resolves.toBe(12);
    expect(client.from).toHaveBeenCalledWith('edupriva_students');
    expect(select).toHaveBeenCalledWith('firestore_id', { count: 'exact', head: true });
    expect(eqSource).toHaveBeenCalledWith('source_project', 'ku');
    expect(eqSchool).toHaveBeenCalledWith('school_id', 'school-1');

    await expect(countImportedRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        collectionName: 'attendance',
    })).rejects.toThrow('Unsupported imported dashboard collection');
});

test('lists imported records with provenance and school filters and guards limits', async () => {
    const { client, builder } = createClient({
        data: [{
            firestore_id: 'exam-1',
            school_id: 'school-1',
            document: { title: 'Midterm' },
        }],
    });

    const exams = await listImportedRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        collectionName: 'exams',
    });
    expect(client.from).toHaveBeenCalledWith('edupriva_exams');
    expect(builder.eq).toHaveBeenCalledWith('source_project', 'ku');
    expect(builder.eq).toHaveBeenCalledWith('school_id', 'school-1');
    expect(exams[0]).toMatchObject({ id: 'exam-1', title: 'Midterm' });
    await expect(listImportedRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        collectionName: 'attendance',
    })).rejects.toThrow('Unsupported imported dashboard collection');
    await expect(listImportedRecords({
        client,
        sourceProject: 'ku',
        schoolId: 'school-1',
        collectionName: 'exams',
        max: 20001,
    })).rejects.toThrow('record limit');
});
