const { withCors } = require('./_lib/cors');
const { authorizeSchoolSms } = require('./_lib/platformBilling');
const { requireAuth, errorResponse } = require('./_lib/chatbotAuth');
const { getSchoolSmsProvider } = require('./_lib/smsProviderSettings');
// netlify/functions/send-sms-modem.js
// Server-side bridge for USB / GSM modems.
//
// Netlify functions cannot access a modem plugged into a user's desktop.
// A local modem gateway is required before this transport can send messages.

const SMS_MODEM_PORT = process.env.SMS_MODEM_PORT || '';

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const SMS_ROLES = new Set([
    'admin', 'school-admin', 'user', 'principal', 'finance', 'headteacher', 'deputy-headteacher'
]);

const json = (statusCode, body) => ({
    statusCode,
    headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    },
    body: JSON.stringify(body)
});

async function getModemStatus() {
    if (!SMS_MODEM_PORT) {
        return { connected: false, port: '', signal: 0, error: 'SMS_MODEM_PORT not set' };
    }
    return {
        connected: false,
        port: SMS_MODEM_PORT,
        signal: 0,
        error: 'The Netlify modem transport is not implemented. Connect a supported local modem gateway.'
    };
}

async function sendThroughModem() {
    throw new Error('The Netlify modem transport is not implemented. No SMS was sent.');
}

async function authorizeLocalModem(event, schoolId, dependencies = {}) {
    const authorize = dependencies.authorizeSchoolSms || authorizeSchoolSms;
    const authenticate = dependencies.requireAuth || requireAuth;
    const getProvider = dependencies.getSchoolSmsProvider || getSchoolSmsProvider;
    let actor;
    try {
        actor = await authorize(event, { schoolId });
    } catch (error) {
        if (error.statusCode !== 401) throw error;
        actor = await authenticate(event);
    }

    const role = String(actor.role || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (actor.schoolId !== schoolId || !SMS_ROLES.has(role)) {
        throw Object.assign(new Error('You are not authorized to use this school modem.'), {
            statusCode: 403
        });
    }

    const provider = await getProvider({ schoolId });
    if (provider !== 'local_sim') {
        throw Object.assign(new Error('This school is not configured for local SIM or modem SMS.'), {
            statusCode: 409
        });
    }
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 204,
            headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'Access-Control-Allow-Methods': 'POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization'
            },
            body: ''
        };
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

    let payload;
    try { payload = JSON.parse(event.body || '{}'); }
    catch { return json(400, { error: 'Invalid JSON' }); }

    const action = payload.action || 'send';
    const schoolId = typeof payload.schoolId === 'string' ? payload.schoolId.trim() : '';
    if (!schoolId) return json(400, { error: 'schoolId is required' });
    try {
        await authorizeLocalModem(event, schoolId);
    } catch (error) {
        console.error('send-sms-modem authorization failed:', error.message);
        return errorResponse(error);
    }

    if (action === 'status') {
        try {
            const status = await getModemStatus();
            return json(200, status);
        } catch (e) {
            return json(200, { connected: false, port: '', signal: 0, error: e.message });
        }
    }

    if (action !== 'send') return json(400, { error: 'Unknown action' });

    const numbers = Array.isArray(payload.numbers) ? payload.numbers : [];
    const message = String(payload.message || '').trim();
    if (numbers.length === 0 || !message) {
        return json(400, { error: 'numbers and message are required' });
    }

    const results = [];
    for (const raw of numbers) {
        const number = String(raw).replace(/\D/g, '');
        try {
            const r = await sendThroughModem(number, message);
            results.push({ number, success: !!r.success, error: r.error });
        } catch (e) {
            results.push({ number, success: false, error: e.message });
        }
        // Small pause between SMS to avoid overrunning the modem buffer.
        await new Promise(res => setTimeout(res, 400));
    }

    const sent = results.filter(r => r.success).length;
    return json(200, {
        success: sent > 0,
        sent,
        failed: results.length - sent,
        results
    });
};

exports.handler = withCors(exports.handler);
exports._test = { authorizeLocalModem };
