// netlify/functions/nativize-users.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

const DEFAULT_PASSWORD = '12345678';

exports.handler = withCors(async (event) => {
    // SECURITY: Require a secret token so random people can't run this
    const authHeader = event.headers.authorization || event.headers.Authorization;
    const expectedToken = process.env.MIGRATION_SECRET;

    if (!expectedToken || authHeader !== `Bearer ${expectedToken}`) {
        return { statusCode: 401, body: JSON.stringify({ error: "Unauthorized" }) };
    }

    const supabaseUrl = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseServiceKey) {
        return { statusCode: 500, body: JSON.stringify({ error: "Missing Supabase credentials" }) };
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    try {
        let allUsers = [];
        let page = 1;
        
        // Fetch all users
        while (true) {
            const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
            if (error) throw error;
            allUsers = allUsers.concat(data.users);
            if (data.users.length < 1000) break;
            page++;
        }

        const results = { total: allUsers.length, updated: 0, failed: 0, errors: [] };

        // Update each user
        for (const user of allUsers) {
            const { error } = await supabase.auth.admin.updateUserById(
                user.id,
                { 
                    password: DEFAULT_PASSWORD,
                    email_confirm: true 
                }
            );

            if (error) {
                results.failed++;
                results.errors.push({ email: user.email, error: error.message });
            } else {
                results.updated++;
            }
        }

        return {
            statusCode: 200,
            body: JSON.stringify({ 
                success: true, 
                message: "Nativization complete", 
                default_password: DEFAULT_PASSWORD,
                ...results 
            }),
        };
    } catch (error) {
        return { statusCode: 500, body: JSON.stringify({ success: false, error: error.message }) };
    }
});
