import React, { useState } from 'react';
import { getSupabaseClient } from '../../services/supabaseAuth';

export default function ChangePasswordModal({ onClose }) {
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        setSuccess('');

        if (newPassword.length < 6) {
            setError('Password must be at least 6 characters.');
            return;
        }
        if (newPassword !== confirmPassword) {
            setError('Passwords do not match.');
            return;
        }

        setLoading(true);
        try {
            const supabase = getSupabaseClient();
            if (!supabase) throw new Error('Supabase is not configured.');

            // This updates the password for the currently logged-in user
            const { error: updateError } = await supabase.auth.updateUser({
                password: newPassword
            });

            if (updateError) throw updateError;

            setSuccess('Password updated successfully!');
            setNewPassword('');
            setConfirmPassword('');
            
            // Optional: Close the modal automatically after 2 seconds
            setTimeout(() => {
                if (onClose) onClose();
            }, 2000);

        } catch (err) {
            console.error('Change password error:', err);
            setError(err.message || 'Failed to update password.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 20, zIndex: 9999,
        }}>
            <div style={{
                background: 'white', borderRadius: 16, maxWidth: 400, width: '100%',
                padding: 28, boxShadow: '0 24px 60px rgba(0,0,0,0.2)',
            }}>
                <h2 style={{ marginTop: 0, color: 'var(--text)' }}>
                    <i className="fas fa-key" style={{ color: 'var(--brand-primary)', marginRight: 8 }} />
                    Change Password
                </h2>
                <p style={{ fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                    Enter a new password for your account.
                </p>

                {error && <div style={{ color: 'red', marginBottom: 12, fontSize: 13 }}>{error}</div>}
                {success && <div style={{ color: 'green', marginBottom: 12, fontSize: 13 }}>{success}</div>}

                <form onSubmit={handleSubmit}>
                    <div style={{ marginBottom: 12 }}>
                        <label style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 5 }}>
                            New Password
                        </label>
                        <input
                            type="password"
                            value={newPassword}
                            onChange={(e) => setNewPassword(e.target.value)}
                            autoFocus
                            style={{ width: '100%', padding: '10px 12px', border: '2px solid var(--border)', borderRadius: 8, fontSize: 14 }}
                        />
                    </div>
                    <div style={{ marginBottom: 16 }}>
                        <label style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 5 }}>
                            Confirm New Password
                        </label>
                        <input
                            type="password"
                            value={confirmPassword}
                            onChange={(e) => setConfirmPassword(e.target.value)}
                            style={{ width: '100%', padding: '10px 12px', border: '2px solid var(--border)', borderRadius: 8, fontSize: 14 }}
                        />
                    </div>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                        <button type="button" onClick={onClose} disabled={loading} className="btn btn-outline" style={{ width: 'auto' }}>
                            Cancel
                        </button>
                        <button type="submit" disabled={loading} className="btn" style={{ width: 'auto' }}>
                            {loading ? 'Saving…' : 'Save Password'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
