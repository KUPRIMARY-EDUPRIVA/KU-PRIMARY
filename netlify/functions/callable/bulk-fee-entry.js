// NEW — Netlify + Supabase session token
async function bulkFeeEntry({ schoolId, studentIds, amount, description, paymentMethod, term, year }) {
  const supabase = getSupabaseClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not logged in');

  const res = await fetch('/.netlify/functions/bulk-fee-entry', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({
      schoolId,
      studentIds,
      amount,
      description,
      paymentMethod,
      term,
      year,
      recordedByName: currentUser?.fullName || '',
    }),
  });

  const payload = await res.json();
  if (!res.ok) throw new Error(payload.error || 'Bulk fee entry failed');
  return payload;   // { success, failed, errors }
}
