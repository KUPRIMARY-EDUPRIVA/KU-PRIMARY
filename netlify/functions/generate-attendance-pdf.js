const { withCors } = require('./_lib/cors');
// netlify/functions/generate-attendance-pdf.js
const PDFDocument = require('pdfkit');
const PAGE_SIZE = 500;
const MAX_ROWS = 10000;
const ADMIN_ROLES = new Set([
    'admin',
    'user',
    'school-admin',
    'principal',
    'headteacher',
    'deputy-headteacher',
]);
const TEACHER_ROLES = new Set(['teacher', 'class-teacher']);
const REPORT_TYPES = new Set(['daily', 'weekly', 'monthly', 'term', 'perStudent', 'chronic']);

function getSupabaseConfig(env = process.env) {
    let baseUrl;
    try {
        const parsed = new URL(env.SUPABASE_URL);
        if (
            parsed.protocol !== 'https:'
            || parsed.pathname !== '/'
            || parsed.username
            || parsed.password
            || parsed.search
            || parsed.hash
        ) throw new Error('invalid Supabase URL');
        baseUrl = parsed.origin;
    } catch {
        throw Object.assign(new Error('Supabase is not configured for attendance reports.'), {
            statusCode: 503,
        });
    }
    if (!env.SUPABASE_SERVICE_ROLE_KEY || /\s/.test(env.SUPABASE_SERVICE_ROLE_KEY)) {
        throw Object.assign(new Error('Supabase is not configured for attendance reports.'), {
            statusCode: 503,
        });
    }
    return { baseUrl, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY };
}

function normalizeRole(value) {
    return String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

function isIsoDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function fetchSupabaseJson(
    url,
    serviceRoleKey,
    fetchImpl = fetch,
    token = serviceRoleKey,
    invalidResponseStatus,
) {
    let response;
    try {
        response = await fetchImpl(url, {
            headers: {
                apikey: serviceRoleKey,
                Authorization: `Bearer ${token}`,
            },
            signal: AbortSignal.timeout(15000),
        });
    } catch {
        throw Object.assign(new Error('Could not reach Supabase for attendance report data.'), {
            statusCode: 503,
        });
    }
    if (!response.ok) {
        const statusCode = response.status >= 500 ? 503 : (invalidResponseStatus || 502);
        throw Object.assign(new Error(`Supabase attendance request failed with HTTP ${response.status}.`), {
            statusCode,
        });
    }
    try {
        return await response.json();
    } catch {
        throw Object.assign(new Error('Supabase returned an invalid attendance response.'), {
            statusCode: 502,
        });
    }
}

async function authenticateSupabaseUser(event, { env = process.env, fetchImpl = fetch } = {}) {
    const { baseUrl, serviceRoleKey } = getSupabaseConfig(env);
    const authorization = event.headers?.authorization || event.headers?.Authorization || '';
    const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
    if (!token) {
        throw Object.assign(new Error('A valid Supabase access token is required.'), { statusCode: 401 });
    }
    const user = await fetchSupabaseJson(
        new URL('/auth/v1/user', baseUrl),
        serviceRoleKey,
        fetchImpl,
        token,
        401,
    );
    if (!user?.id) {
        throw Object.assign(new Error('Supabase returned an invalid user session.'), { statusCode: 502 });
    }

    const endpoint = new URL('/rest/v1/edupriva_user_tenant_memberships', baseUrl);
    endpoint.searchParams.set('select', 'source_project,school_id,role');
    endpoint.searchParams.set('auth_user_id', `eq.${user.id}`);
    const memberships = await fetchSupabaseJson(endpoint, serviceRoleKey, fetchImpl);
    if (!Array.isArray(memberships)) {
        throw Object.assign(new Error('Supabase returned an invalid membership result.'), { statusCode: 502 });
    }
    return { user, memberships, baseUrl, serviceRoleKey };
}

async function fetchTenantRows({
    table,
    sourceProject,
    schoolId,
    className,
    from,
    to,
    baseUrl,
    serviceRoleKey,
    fetchImpl = fetch,
}) {
    const rows = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
        const endpoint = new URL(`/rest/v1/edupriva_${table}`, baseUrl);
        endpoint.searchParams.set('select', 'firestore_id,school_id,document');
        endpoint.searchParams.set('source_project', `eq.${sourceProject}`);
        endpoint.searchParams.set('school_id', `eq.${schoolId}`);
        endpoint.searchParams.set('limit', String(PAGE_SIZE));
        endpoint.searchParams.set('offset', String(offset));
        if (className) endpoint.searchParams.set('document->>class', `eq.${className}`);
        if (from) endpoint.searchParams.set('document->>date', `gte.${from}`);
        if (to) endpoint.searchParams.set('document->>date', `lte.${to}`);
        const page = await fetchSupabaseJson(endpoint, serviceRoleKey, fetchImpl);
        if (!Array.isArray(page)) {
            throw Object.assign(new Error('Supabase returned an invalid attendance dataset.'), {
                statusCode: 502,
            });
        }
        rows.push(...page);
        if (page.length < PAGE_SIZE) return rows;
    }
    throw Object.assign(new Error(`Attendance report exceeds the ${MAX_ROWS} record limit.`), {
        statusCode: 413,
    });
}

async function authorizeReport({ body, actor, fetchImpl = fetch }) {
    const schoolId = typeof body.schoolId === 'string' ? body.schoolId.trim() : '';
    const requestedSource = typeof body.sourceProject === 'string' ? body.sourceProject.trim() : '';
    const cls = typeof body.cls === 'string' ? body.cls.trim() : '';
    if (!schoolId || !cls || !REPORT_TYPES.has(body.reportType)) {
        throw Object.assign(new Error('Missing or invalid attendance report parameters.'), {
            statusCode: 400,
        });
    }
    const memberships = actor.memberships.filter((membership) =>
        membership.school_id === schoolId
        && (!requestedSource || membership.source_project === requestedSource)
    );
    if (memberships.length !== 1) {
        throw Object.assign(new Error('You do not have a unique approved membership in this school.'), {
            statusCode: memberships.length ? 409 : 403,
        });
    }

    const membership = memberships[0];
    const role = normalizeRole(membership.role);
    if (!ADMIN_ROLES.has(role) && !TEACHER_ROLES.has(role)) {
        throw Object.assign(new Error('You are not authorized to export this attendance report.'), {
            statusCode: 403,
        });
    }

    const schoolEndpoint = new URL('/rest/v1/edupriva_schools', actor.baseUrl);
    schoolEndpoint.searchParams.set('select', 'document');
    schoolEndpoint.searchParams.set('source_project', `eq.${membership.source_project}`);
    schoolEndpoint.searchParams.set('school_id', `eq.${schoolId}`);
    schoolEndpoint.searchParams.set('limit', '1');
    const [schoolRows, authRows] = await Promise.all([
        fetchSupabaseJson(schoolEndpoint, actor.serviceRoleKey, fetchImpl),
        TEACHER_ROLES.has(role)
            ? (async () => {
                const endpoint = new URL('/rest/v1/edupriva_auth_user_map', actor.baseUrl);
                endpoint.searchParams.set('select', 'firebase_uid');
                endpoint.searchParams.set('source_project', `eq.${membership.source_project}`);
                endpoint.searchParams.set('auth_user_id', `eq.${actor.user.id}`);
                endpoint.searchParams.set('limit', '1');
                return fetchSupabaseJson(endpoint, actor.serviceRoleKey, fetchImpl);
            })()
            : Promise.resolve([]),
    ]);
    const schoolDocument = schoolRows?.[0]?.document;
    if (!schoolDocument || typeof schoolDocument !== 'object' || Array.isArray(schoolDocument)) {
        throw Object.assign(new Error('School attendance settings are unavailable.'), { statusCode: 404 });
    }
    if (TEACHER_ROLES.has(role)) {
        const firebaseUid = authRows?.[0]?.firebase_uid;
        const assignedTeacher = schoolDocument.classTeachers?.[cls];
        if (!firebaseUid || assignedTeacher !== firebaseUid) {
            throw Object.assign(new Error('You are not assigned to this class.'), { statusCode: 403 });
        }
    }

    const school = {
        name: schoolDocument.name || schoolDocument.schoolName || 'School',
        motto: schoolDocument.motto || '',
        address: schoolDocument.address || '',
        phone: schoolDocument.phone || '',
        email: schoolDocument.email || '',
        logoUrl: schoolDocument.logoUrl || '',
    };
    const classTeacher = {
        name: actor.user.user_metadata?.full_name
            || actor.user.user_metadata?.name
            || actor.user.email
            || '',
    };
    return { membership, school, classTeacher, cls };
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
async function fetchImageBuffer(url, env = process.env) {
    if (!url) return null;
    try {
        const parsed = new URL(url);
        const allowedHosts = new Set(
            String(env.ATTENDANCE_PDF_IMAGE_HOSTS || '')
                .split(',')
                .map((host) => host.trim().toLowerCase())
                .filter(Boolean),
        );
        try {
            allowedHosts.add(new URL(env.SUPABASE_URL).hostname.toLowerCase());
        } catch {
            return null;
        }
        if (
            parsed.protocol !== 'https:'
            || parsed.username
            || parsed.password
            || (parsed.port && parsed.port !== '443')
            || !allowedHosts.has(parsed.hostname.toLowerCase())
            || /^(localhost|.*\.local)$/i.test(parsed.hostname)
            || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(parsed.hostname)
            || /^172\.(1[6-9]|2\d|3[01])\./.test(parsed.hostname)
        ) return null;
        const res = await fetch(parsed, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        const contentLength = Number(res.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > 5_000_000) return null;
        const arr = await res.arrayBuffer();
        if (arr.byteLength > 5_000_000) return null;
        return Buffer.from(arr);
    } catch (e) {
        console.warn('Image fetch failed:', url, e.message);
        return null;
    }
}

const fmtDate = (iso) => {
    if (!iso) return '';
    try {
        return new Date(iso).toLocaleDateString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
        });
    } catch { return iso; }
};

// Draw the school header block — only called on page 1.
function drawSchoolHeader(doc, { school, logoBuf, reportTitle, reportSubtitle, classTeacher }) {
    const pageW = doc.page.width;
    const left = 50;
    const right = pageW - 50;
    let y = 50;

    // Logo (left)
    if (logoBuf) {
        try {
            doc.image(logoBuf, left, y, { fit: [70, 70] });
        } catch (e) {
            console.warn('Logo render failed:', e.message);
        }
    }

    // School details (center-right)
    doc.font('Helvetica-Bold').fontSize(18).fillColor('#1a237e')
        .text(school.name || 'School', left + 85, y, { width: right - left - 85 });
    doc.font('Helvetica').fontSize(10).fillColor('#555');
    if (school.motto) doc.text(school.motto, { width: right - left - 85 });
    const contactLine = [school.address, school.phone, school.email].filter(Boolean).join('  •  ');
    if (contactLine) doc.text(contactLine, { width: right - left - 85 });

    // Accent rule
    y = doc.y + 12;
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#1a237e').lineWidth(1.5).stroke();

    // Report title bar
    y += 10;
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#1a237e')
        .text(reportTitle, left, y, { width: right - left, align: 'center' });
    y = doc.y + 2;
    if (reportSubtitle) {
        doc.font('Helvetica').fontSize(10).fillColor('#555')
            .text(reportSubtitle, left, y, { width: right - left, align: 'center' });
        y = doc.y;
    }
    if (classTeacher?.name) {
        doc.font('Helvetica-Oblique').fontSize(9).fillColor('#666')
            .text(`Class Teacher: ${classTeacher.name}`, left, y + 4, { width: right - left, align: 'center' });
        y = doc.y;
    }

    // Ready to render body ~30px below
    doc.y = y + 18;
}

// ------------------------------------------------------------
// Table renderer — flows pages naturally, no header on later pages.
// ------------------------------------------------------------
function drawTable(doc, columns, rows, opts = {}) {
    const left = 50;
    const right = doc.page.width - 50;
    const totalW = right - left;
    const totalFlex = columns.reduce((a, c) => a + (c.width || 1), 0);
    const widths = columns.map((c) => ((c.width || 1) / totalFlex) * totalW);

    const rowHeight = opts.rowHeight || 22;
    const headerHeight = 24;

    const drawHeader = () => {
        const y = doc.y;
        doc.rect(left, y, totalW, headerHeight).fill('#1a237e');
        doc.fillColor('white').font('Helvetica-Bold').fontSize(10);
        let x = left;
        columns.forEach((c, i) => {
            doc.text(String(c.label || ''), x + 6, y + 6, {
                width: widths[i] - 12,
                align: c.align || 'left',
                lineBreak: false,
            });
            x += widths[i];
        });
        doc.y = y + headerHeight;
        doc.x = left;
    };

    const ensureSpace = (needed) => {
        const bottom = doc.page.height - 50;
        if (doc.y + needed > bottom) {
            doc.addPage();
        }
    };

    drawHeader();

    doc.font('Helvetica').fontSize(9).fillColor('#111');

    rows.forEach((row, idx) => {
        ensureSpace(rowHeight);
        const y = doc.y;
        // zebra
        if (idx % 2 === 1) {
            doc.rect(left, y, totalW, rowHeight).fill('#f7f9fc');
        }
        doc.fillColor('#111');
        let x = left;
        columns.forEach((c, i) => {
            const text = c.render ? c.render(row) : (row[c.key] ?? '');
            doc.text(String(text), x + 6, y + 6, {
                width: widths[i] - 12,
                align: c.align || 'left',
                lineBreak: false,
            });
            x += widths[i];
        });
        doc.moveTo(left, y + rowHeight).lineTo(right, y + rowHeight)
            .strokeColor('#e0e0e0').lineWidth(0.5).stroke();
        doc.y = y + rowHeight;
    });

    // Summary row (optional)
    if (opts.summaryRow) {
        ensureSpace(rowHeight);
        const y = doc.y;
        doc.rect(left, y, totalW, rowHeight).fill('#eef2ff');
        doc.fillColor('#1a237e').font('Helvetica-Bold').fontSize(9);
        let x = left;
        columns.forEach((c, i) => {
            const text = opts.summaryRow[c.key] ?? '';
            doc.text(String(text), x + 6, y + 6, {
                width: widths[i] - 12,
                align: c.align || 'left',
                lineBreak: false,
            });
            x += widths[i];
        });
        doc.y = y + rowHeight;
    }
}

// ------------------------------------------------------------
// Build the report payload from the authorized Supabase tenant.
// ------------------------------------------------------------
function mapDocument(row) {
    if (!row?.document || typeof row.document !== 'object' || Array.isArray(row.document)) {
        throw Object.assign(new Error(`Imported record ${row?.firestore_id || ''} is malformed.`), {
            statusCode: 502,
        });
    }
    return { ...row.document, id: row.firestore_id, schoolId: row.document.schoolId || row.school_id };
}

async function loadAttendance({ membership, cls, from, to, actor, fetchImpl }) {
    const rows = await fetchTenantRows({
        table: 'attendance',
        sourceProject: membership.source_project,
        schoolId: membership.school_id,
        className: cls,
        from,
        to,
        baseUrl: actor.baseUrl,
        serviceRoleKey: actor.serviceRoleKey,
        fetchImpl,
    });
    return rows.map(mapDocument).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
}

async function loadRoster({ membership, cls, actor, fetchImpl }) {
    const rows = await fetchTenantRows({
        table: 'students',
        sourceProject: membership.source_project,
        schoolId: membership.school_id,
        className: cls,
        baseUrl: actor.baseUrl,
        serviceRoleKey: actor.serviceRoleKey,
        fetchImpl,
    });
    return rows
        .map(mapDocument)
        .filter((s) => !s.isDeleted)
        .sort((a, b) => {
            const aId = a.admissionNumber || a.studentId || '';
            const bId = b.admissionNumber || b.studentId || '';
            if (aId && bId) return String(aId).localeCompare(String(bId), undefined, { numeric: true });
            const an = `${a.firstName || ''} ${a.lastName || ''}`.toLowerCase();
            const bn = `${b.firstName || ''} ${b.lastName || ''}`.toLowerCase();
            return an.localeCompare(bn);
        });
}

// ------------------------------------------------------------
// Report builders
// ------------------------------------------------------------
function buildDailyReport(doc, { school, logoBuf, classTeacher, cls, date, record, roster }) {
    drawSchoolHeader(doc, {
        school, logoBuf,
        reportTitle: 'DAILY ATTENDANCE REPORT',
        reportSubtitle: `${cls}  •  ${fmtDate(date)}`,
        classTeacher,
    });

    if (!record) {
        doc.font('Helvetica').fontSize(12).fillColor('#888')
            .text('No attendance was recorded for this date.', { align: 'center' });
        return;
    }

    const rows = (record.entries || []).map((e) => ({
        adm: e.admissionNumber || '',
        name: e.name || '',
        status: (e.status || 'present').toUpperCase(),
        note: e.note || '',
    }));

    // Summary stats block
    const c = record.counts || {};
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#1a237e').text('Summary');
    doc.font('Helvetica').fontSize(10).fillColor('#111');
    doc.text(`Present: ${c.present || 0}   |   Absent: ${c.absent || 0}   |   Late: ${c.late || 0}   |   Excused: ${c.excused || 0}`);
    doc.moveDown(0.5);

    drawTable(doc,
        [
            { key: 'adm',    label: 'Adm No',  width: 2 },
            { key: 'name',   label: 'Name',    width: 5 },
            { key: 'status', label: 'Status',  width: 2, align: 'center' },
            { key: 'note',   label: 'Note',    width: 4 },
        ],
        rows
    );
}

function buildSummaryReport(doc, { school, logoBuf, classTeacher, cls, from, to, records, roster, title }) {
    // Aggregate
    const totals = { present: 0, absent: 0, late: 0, excused: 0, marks: 0 };
    const perStudent = new Map();
    roster.forEach((s) => perStudent.set(s.id, {
        adm: s.admissionNumber || s.studentId || '',
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        present: 0, absent: 0, late: 0, excused: 0, total: 0,
    }));

    records.forEach((rec) => {
        (rec.entries || []).forEach((e) => {
            const st = e.status || 'present';
            if (totals[st] !== undefined) totals[st]++;
            totals.marks++;
            const row = perStudent.get(e.studentId);
            if (row) {
                if (row[st] !== undefined) row[st]++;
                row.total++;
            }
        });
    });

    drawSchoolHeader(doc, {
        school, logoBuf,
        reportTitle: title.toUpperCase(),
        reportSubtitle: `${cls}  •  ${fmtDate(from)}  →  ${fmtDate(to)}`,
        classTeacher,
    });

    // Overview block
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#1a237e').text('Overview');
    doc.font('Helvetica').fontSize(10).fillColor('#111');
    const rate = totals.marks > 0 ? Math.round(((totals.present + totals.late) / totals.marks) * 100) : 0;
    doc.text(`Days recorded: ${records.length}`);
    doc.text(`Marks: ${totals.marks}`);
    doc.text(`Present: ${totals.present}   |   Absent: ${totals.absent}   |   Late: ${totals.late}   |   Excused: ${totals.excused}`);
    doc.text(`Overall attendance rate: ${rate}%`);
    doc.moveDown(0.8);

    const rows = [...perStudent.values()].map((r) => ({
        ...r,
        rate: r.total > 0 ? Math.round(((r.present + r.late) / r.total) * 100) : 0,
    }));

    drawTable(doc,
        [
            { key: 'adm',      label: 'Adm No',  width: 2 },
            { key: 'name',     label: 'Name',    width: 5 },
            { key: 'present',  label: 'P',       width: 1, align: 'center' },
            { key: 'absent',   label: 'A',       width: 1, align: 'center' },
            { key: 'late',     label: 'L',       width: 1, align: 'center' },
            { key: 'excused',  label: 'E',       width: 1, align: 'center' },
            { key: 'total',    label: 'Days',    width: 1, align: 'center' },
            { key: 'rate',     label: 'Rate %',  width: 1, align: 'right',
              render: (r) => `${r.rate}%` },
        ],
        rows
    );
}

function buildPerStudentReport(doc, { school, logoBuf, classTeacher, cls, from, to, records, roster }) {
    drawSchoolHeader(doc, {
        school, logoBuf,
        reportTitle: 'PER-STUDENT ATTENDANCE',
        reportSubtitle: `${cls}  •  ${fmtDate(from)}  →  ${fmtDate(to)}`,
        classTeacher,
    });

    // Map student -> array of {date, status, note}
    const byStudent = new Map();
    roster.forEach((s) => byStudent.set(s.id, []));
    records.forEach((rec) => {
        (rec.entries || []).forEach((e) => {
            const list = byStudent.get(e.studentId);
            if (list) list.push({
                date: rec.date,
                status: e.status || 'present',
                note: e.note || '',
            });
        });
    });

    roster.forEach((s) => {
        const events = (byStudent.get(s.id) || []).sort((a, b) => a.date.localeCompare(b.date));
        if (events.length === 0) return;

        doc.addPage();
        doc.font('Helvetica-Bold').fontSize(13).fillColor('#1a237e')
            .text(`${s.firstName || ''} ${s.lastName || ''}`.trim());
        doc.font('Helvetica').fontSize(10).fillColor('#555')
            .text(`Adm No: ${s.admissionNumber || s.studentId || '—'}`);
        doc.moveDown(0.4);

        drawTable(doc,
            [
                { key: 'date',   label: 'Date',   width: 3 },
                { key: 'status', label: 'Status', width: 2, align: 'center',
                  render: (r) => r.status.toUpperCase() },
                { key: 'note',   label: 'Note',   width: 5 },
            ],
            events
        );
    });
}

function buildChronicReport(doc, { school, logoBuf, classTeacher, cls, from, to, records, roster }) {
    const THRESHOLD = 20; // percent absent or lower => chronic

    const totals = new Map();
    roster.forEach((s) => totals.set(s.id, {
        adm: s.admissionNumber || s.studentId || '',
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        present: 0, late: 0, absent: 0, excused: 0, total: 0,
    }));

    records.forEach((rec) => {
        (rec.entries || []).forEach((e) => {
            const row = totals.get(e.studentId);
            if (!row) return;
            const st = e.status || 'present';
            if (row[st] !== undefined) row[st]++;
            row.total++;
        });
    });

    const chronic = [...totals.values()]
        .map((r) => ({ ...r, rate: r.total > 0 ? Math.round(((r.present + r.late) / r.total) * 100) : 0 }))
        .filter((r) => r.total > 0 && r.rate < 100 - THRESHOLD)
        .sort((a, b) => a.rate - b.rate);

    drawSchoolHeader(doc, {
        school, logoBuf,
        reportTitle: 'CHRONIC ABSENTEE REPORT',
        reportSubtitle: `${cls}  •  ${fmtDate(from)}  →  ${fmtDate(to)}  •  Threshold: <${THRESHOLD}% presence`,
        classTeacher,
    });

    if (chronic.length === 0) {
        doc.font('Helvetica').fontSize(12).fillColor('#16a34a')
            .text('No chronic absentees in this period.', { align: 'center' });
        return;
    }

    drawTable(doc,
        [
            { key: 'adm',      label: 'Adm No',   width: 2 },
            { key: 'name',     label: 'Name',     width: 5 },
            { key: 'present',  label: 'Present',  width: 1, align: 'center' },
            { key: 'absent',   label: 'Absent',   width: 1, align: 'center' },
            { key: 'total',    label: 'Days',     width: 1, align: 'center' },
            { key: 'rate',     label: 'Rate %',   width: 1, align: 'right',
              render: (r) => `${r.rate}%` },
        ],
        chronic
    );
}

// ------------------------------------------------------------
// HTTP handler
// ------------------------------------------------------------
exports.handler = async (event) => {
    if (event.httpMethod !== 'POST') {
        return { statusCode: 405, body: 'Method not allowed' };
    }

    try {
        let body;
        try {
            body = JSON.parse(event.body || '{}');
        } catch {
            return { statusCode: 400, body: 'Request body must be valid JSON.' };
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return { statusCode: 400, body: 'Request body must be an object.' };
        }
        const actor = await authenticateSupabaseUser(event);
        const authorized = await authorizeReport({ body, actor });
        const from = typeof body.from === 'string' ? body.from : '';
        const to = typeof body.to === 'string' ? body.to : '';
        if (!isIsoDate(from) || !isIsoDate(to) || from > to) {
            return { statusCode: 400, body: 'A valid date range is required.' };
        }
        if (body.reportType === 'daily' && body.reportDate
            && (!isIsoDate(body.reportDate) || body.reportDate < from || body.reportDate > to)) {
            return { statusCode: 400, body: 'The report date must be within the selected date range.' };
        }

        const [records, roster, logoBuf] = await Promise.all([
            loadAttendance({
                membership: authorized.membership,
                cls: authorized.cls,
                from,
                to,
                actor,
            }),
            loadRoster({
                membership: authorized.membership,
                cls: authorized.cls,
                actor,
            }),
            fetchImageBuffer(authorized.school.logoUrl),
        ]);

        const doc = new PDFDocument({
            size: 'A4',
            margin: 50,
            bufferPages: true,
            info: {
                Title: `Attendance Report — ${authorized.cls}`,
                Author: authorized.school.name || 'EduPriva',
            },
        });

        const chunks = [];
        doc.on('data', (c) => chunks.push(c));

        const done = new Promise((resolve) => doc.on('end', resolve));

        const ctx = {
            school: authorized.school,
            logoBuf,
            classTeacher: authorized.classTeacher,
            cls: authorized.cls,
            from,
            to,
            records,
            roster,
        };

        if (body.reportType === 'daily') {
            const rec = records.find((r) => r.date === (body.reportDate || from)) || records[0] || null;
            buildDailyReport(doc, {
                ...ctx,
                date: body.reportDate || from,
                record: rec,
            });
        } else if (body.reportType === 'weekly') {
            buildSummaryReport(doc, { ...ctx, title: 'Weekly Attendance Summary' });
        } else if (body.reportType === 'monthly') {
            buildSummaryReport(doc, { ...ctx, title: 'Monthly Attendance Summary' });
        } else if (body.reportType === 'term') {
            buildSummaryReport(doc, { ...ctx, title: 'Term Attendance Summary' });
        } else if (body.reportType === 'perStudent') {
            buildPerStudentReport(doc, ctx);
        } else if (body.reportType === 'chronic') {
            buildChronicReport(doc, ctx);
        }

        doc.end();
        await done;

        const buffer = Buffer.concat(chunks);

        return {
            statusCode: 200,
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': `attachment; filename="attendance_${body.reportType}_${authorized.cls}.pdf"`,
                'Cache-Control': 'no-store, max-age=0',
            },
            isBase64Encoded: true,
            body: buffer.toString('base64'),
        };
    } catch (e) {
        console.error('generate-attendance-pdf failed:', e.message);
        return { statusCode: e.statusCode || 500, body: e.message || 'Attendance report generation failed.' };
    }
};

exports.handler = withCors(exports.handler);

exports._test = { authorizeReport, getSupabaseConfig, normalizeRole };
