async function voidTransaction({ schoolId, txnId, reason, performedByName }) {
  const supabase = getSupabaseClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not logged in');

  const res = await fetch('/.netlify/functions/void-transaction', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ schoolId, txnId, reason, performedByName }),
  });

  const payload = await res.json();
  if (!res.ok) throw new Error(payload.error || 'Void failed');
  return payload;   // { success, reversalId, newBalance }
}
