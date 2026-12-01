import { getSupabaseClient } from './supabaseAuth';

const TABLE = 'edupriva_legal_documents';
const DOCUMENT_TYPES = new Set(['terms', 'privacy']);

function getClient(client) {
    const supabase = client || getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured for legal documents.');
    return supabase;
}

function validateType(documentType) {
    if (!DOCUMENT_TYPES.has(documentType)) {
        throw new Error('Select a valid legal document.');
    }
}

function mapDocumentError(error) {
    if (['PGRST205', '42P01'].includes(error?.code)) {
        throw new Error('Legal documents are not configured. Apply the Phase 9 migration first.');
    }
    throw error;
}

export async function getLegalDocuments({ client } = {}) {
    const supabase = getClient(client);
    const { data, error } = await supabase
        .from(TABLE)
        .select('document_type,title,content,updated_at')
        .order('document_type');
    if (error) mapDocumentError(error);
    if (!Array.isArray(data)) throw new Error('Supabase returned invalid legal document data.');
    return data;
}

export async function getLegalDocument(documentType, { client } = {}) {
    validateType(documentType);
    const supabase = getClient(client);
    const { data, error } = await supabase
        .from(TABLE)
        .select('document_type,title,content,updated_at')
        .eq('document_type', documentType)
        .maybeSingle();
    if (error) mapDocumentError(error);
    if (!data) throw new Error('This legal document has not been published.');
    return data;
}

export async function saveLegalDocument({
    client,
    documentType,
    title,
    content,
    userId,
}) {
    validateType(documentType);
    const cleanTitle = String(title || '').trim();
    const cleanContent = String(content || '').trim();
    if (!userId) throw new Error('A signed-in platform administrator is required.');
    if (!cleanTitle || cleanTitle.length > 160) {
        throw new Error('The title must contain 1 to 160 characters.');
    }
    if (!cleanContent || cleanContent.length > 50000) {
        throw new Error('The document must contain 1 to 50,000 characters.');
    }

    const supabase = getClient(client);
    const { data, error } = await supabase
        .from(TABLE)
        .update({
            title: cleanTitle,
            content: cleanContent,
            updated_by: userId,
            updated_at: new Date().toISOString(),
        })
        .eq('document_type', documentType)
        .select('document_type,title,content,updated_at')
        .single();
    if (error) mapDocumentError(error);
    return data;
}
