// netlify/functions/backfill-email-domains.js
const { withCors } = require('./_lib/cors');
const { createClient } = require('@supabase/supabase-js');

function deriveEmailDomain(schoolName) {
    if (!schoolName) return '';
    const firstWord = String(schoolName)
        .split(' ')[0]
        .toLowerCase()
        .replace(/[^a-z]/g, '');
    return firstWord ? `${firstWord}school.com` : '';
}

exports.handler = withCors(async () => {
    // Initialize Supabase with the Service Role Key to bypass RLS
    const supabaseUrl = process.env.SUPABASE_URL || process.env.REACT_APP_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseServiceKey) {
        return {
            statusCode: 500,
            body: JSON.stringify({ success: false, message: 'Supabase credentials are missing in environment variables.' }),
        };
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    try {
        // 1. Fetch all schools that don't have an emailDomain yet
        // Note: Change 'schools' to 'firebase_migration_schools' if you haven't renamed the table yet.
        const { data: schools, error: fetchError } = await supabase
            .from('schools')
            .select('*')
            .is('emailDomain', null); 

        if (fetchError) throw fetchError;

        let updated = 0;
        let skipped = 0;

        // 2. Loop through and update them
        for (const school of schools) {
            const schoolName = school.schoolName || school.name || school.school_name;
            const domain = deriveEmailDomain(schoolName);
            
            if (!domain) { 
                skipped++; 
                continue; 
            }

            // Determine the primary key column name (id or firestore_id)
            const primaryKey = school.id ? 'id' : 'firestore_id';
            const schoolId = school.id || school.firestore_id;

            const { error: updateError } = await supabase
                .from('schools')
                .update({
                    emailDomain: domain,
                    schoolDomain: domain.replace(/\.com$/, ''),
                    updatedAt: new Date().toISOString(),
                })
                .eq(primaryKey, schoolId);

            if (updateError) {
                console.error(`Failed to update school ${schoolId}:`, updateError);
                skipped++;
            } else {
                updated++;
            }
        }

        return {
            statusCode: 200,
            body: JSON.stringify({ 
                success: true, 
                scanned: schools.length, 
                updated, 
                skipped 
            }),
        };
    } catch (error) {
        console.error('Backfill error:', error);
        return { 
            statusCode: 500, 
            body: JSON.stringify({ success: false, message: error.message }) 
        };
    }
});
