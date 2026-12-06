// src/pages/PlatformAdmin/Users.jsx
import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { getSupabaseClient } from '../../services/supabaseAuth';
import { fetchNetlifyFunction } from '../../services/netlifyApi';
import { normalizeRole } from '../../utils/roles';
import Layout from '../../components/Layout/Layout';
import LoadingSpinner from '../../components/Common/LoadingSpinner';

// ─────────────────────────────────────────────────────────────
// Supabase tables
// ─────────────────────────────────────────────────────────────
const USERS_TABLE = 'edupriva_users';

const MANAGED_ADMIN_ROLES = new Set([
    'admin', 'user', 'school-admin', 'principal',
    'headteacher', 'deputy-headteacher', 'accountant', 'finance',
]);

const SOFT_DELETE_DAYS = 30;

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────
function requireClient() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Supabase is not configured.');
    return supabase;
}

function flattenUserRow(row) {
    const doc = row.document || {};
    return {
        id: row.firestore_id,
        ...doc,
        uid: doc.uid || row.firestore_id,
    };
}

async function platformAdminAction(action, details = {}) {
    const supabase = requireClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not logged in.');

    const response = await fetchNetlifyFunction('manage-school-admins', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ action, ...details }),
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(result.error || 'Administrator operation failed.');
    }
    return result;
}

export default function PlatformUsers() {
    const { currentUser } = useAuth();
    const [users, setUsers] = useState([]);
    const [loading, setLoading] = useState(true);
    const [searchTerm, setSearchTerm] = useState('');
    const [showDeleted, setShowDeleted] = useState(false);

    useEffect(() => {
        loadUsers();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ─────────────────────────────────────────────────────────
    // Load all users (active by default)
    // ─────────────────────────────────────────────────────────
    const loadUsers = async () => {
        setLoading(true);
        try {
            const supabase = requireClient();
            const { data, error } = await supabase
                .from(USERS_TABLE)
                .select('firestore_id, school_id, document');

            if (error) throw error;
            setUsers((data || []).map(flattenUserRow));
        } catch (error) {
            console.error('Error loading users:', error);
            alert('Failed to load users: ' + error.message);
        } finally {
            setLoading(false);
        }
    };

    // ─────────────────────────────────────────────────────────
    // Change a user's role
    // ─────────────────────────────────────────────────────────
    const handleRoleChange = async (userId, newRole) => {
        try {
            const selectedUser = users.find((user) => user.id === userId);
            if (!selectedUser) throw new Error('User not found.');
            const currentRole = normalizeRole(selectedUser.role);

            if (MANAGED_ADMIN_ROLES.has(currentRole) && currentRole !== normalizeRole(newRole)) {
                throw new Error(
                    'Administrator accounts cannot be reassigned. Request account deletion and obtain the account owner\'s approval first.'
                );
            }

            // Promoting to Admin goes through the Netlify bridge so role
            // counters and memberships stay in sync.
            if (normalizeRole(newRole) === 'admin' && currentRole !== 'admin') {
                await platformAdminAction('platform-set-role', { targetUid: userId, role: 'admin' });
                await loadUsers();
                alert('Admin role assigned successfully.');
                return;
            }

            // Any other role change is a straightforward document patch.
            const supabase = requireClient();

            const { data: existing, error: readErr } = await supabase
                .from(USERS_TABLE)
                .select('document')
                .eq('firestore_id', userId)
                .maybeSingle();
            if (readErr) throw readErr;
            if (!existing) throw new Error('User not found.');

            const merged = { ...(existing.document || {}), role: newRole, updatedAt: new Date().toISOString() };
            const { error: updErr } = await supabase
                .from(USERS_TABLE)
                .update({ document: merged })
                .eq('firestore_id', userId);
            if (updErr) throw updErr;

            setUsers(users.map((u) => (u.id === userId ? { ...u, role: newRole } : u)));
            alert('User role updated successfully!');
        } catch (error) {
            console.error('Error updating role:', error);
            alert('Failed to update role: ' + error.message);
        }
    };

    // ─────────────────────────────────────────────────────────
    // Soft-delete a user
    //   - Managed admin roles → request deletion via Netlify
    //   - Everything else     → mark document as deleted
    //
    // The row stays in edupriva_users with status='deleted' until the
    // nightly sweep (30-day delay) hard-deletes both the row and the
    // Supabase Auth account.
    // ─────────────────────────────────────────────────────────
    const handleDeleteUser = async (userId) => {
        const target = users.find((user) => user.id === userId);
        if (!target) return;

        const isManagedAdmin = MANAGED_ADMIN_ROLES.has(normalizeRole(target.role));
        const confirmation = isManagedAdmin
            ? 'This will request deletion of the administrator account. The account owner must approve before their sign-in credentials and school record are deleted. Continue?'
            : `Mark this user for deletion?\n\nThey will be hidden from the platform immediately. Their account and all data will be permanently removed after ${SOFT_DELETE_DAYS} days. You can restore them any time before then.`;

        if (!window.confirm(confirmation)) return;

        try {
            if (isManagedAdmin) {
                await platformAdminAction('platform-request-deletion', { targetUid: userId });
                alert('Deletion request sent. The account owner must approve it before removal.');
                return;
            }

            // Non-managed users: soft delete via document patch
            const supabase = requireClient();

            const { data: existing, error: readErr } = await supabase
                .from(USERS_TABLE)
                .select('document')
                .eq('firestore_id', userId)
                .maybeSingle();
            if (readErr) throw readErr;
            if (!existing) throw new Error('User not found.');

            const merged = {
                ...(existing.document || {}),
                status: 'deleted',
                deletedAt: new Date().toISOString(),
                deletedBy: currentUser?.uid || null,
                updatedAt: new Date().toISOString(),
            };

            const { error: updErr } = await supabase
                .from(USERS_TABLE)
                .update({ document: merged })
                .eq('firestore_id', userId);
            if (updErr) throw updErr;

            setUsers(users.map((u) => (u.id === userId ? { ...u, status: 'deleted', deletedAt: merged.deletedAt } : u)));
            alert(`User marked for deletion. Data will be removed after ${SOFT_DELETE_DAYS} days.`);
        } catch (error) {
            console.error('Error deleting user:', error);
            alert('Failed to delete user: ' + error.message);
        }
    };

    // ─────────────────────────────────────────────────────────
    // Restore a soft-deleted user
    // ─────────────────────────────────────────────────────────
    const handleRestoreUser = async (userId) => {
        if (!window.confirm('Restore this user account?')) return;

        try {
            const supabase = requireClient();

            const { data: existing, error: readErr } = await supabase
                .from(USERS_TABLE)
                .select('document')
                .eq('firestore_id', userId)
                .maybeSingle();
            if (readErr) throw readErr;
            if (!existing) throw new Error('User not found.');

            const merged = {
                ...(existing.document || {}),
                status: 'active',
                deletedAt: null,
                deletedBy: null,
                updatedAt: new Date().toISOString(),
            };

            const { error: updErr } = await supabase
                .from(USERS_TABLE)
                .update({ document: merged })
                .eq('firestore_id', userId);
            if (updErr) throw updErr;

            setUsers(users.map((u) => (u.id === userId ? { ...u, status: 'active', deletedAt: null } : u)));
            alert('User restored successfully.');
        } catch (error) {
            console.error('Error restoring user:', error);
            alert('Failed to restore user: ' + error.message);
        }
    };

    // ─────────────────────────────────────────────────────────
    // Filtered + sorted view
    // ─────────────────────────────────────────────────────────
    const visibleUsers = users.filter((user) => {
        const isDeleted = user.status === 'deleted';
        if (showDeleted && !isDeleted) return false;
        if (!showDeleted && isDeleted) return false;
        return true;
    });

    const filteredUsers = visibleUsers.filter((user) =>
        (user.fullName || user.firstName || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (user.email || '').toLowerCase().includes(searchTerm.toLowerCase())
    );

    const deletedCount = users.filter((u) => u.status === 'deleted').length;

    if (loading) {
        return <LoadingSpinner fullScreen text="Loading users..." />;
    }

    return (
        <Layout title="Platform Users">
            <div style={{ padding: '20px' }}>
                <div
                    style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: '20px',
                        flexWrap: 'wrap',
                        gap: '10px',
                    }}
                >
                    <h2 style={{ color: 'var(--secondary)' }}>
                        <i className="fas fa-users-cog"></i> Platform Users
                    </h2>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <button
                            type="button"
                            onClick={() => setShowDeleted((v) => !v)}
                            style={{
                                padding: '8px 14px',
                                borderRadius: 8,
                                fontWeight: 600,
                                fontSize: 13,
                                background: showDeleted ? 'var(--danger)' : 'transparent',
                                color: showDeleted ? 'white' : 'var(--secondary)',
                                border: '2px solid var(--border)',
                                cursor: 'pointer',
                            }}
                        >
                            <i className={`fas ${showDeleted ? 'fa-undo' : 'fa-trash'}`}></i>{' '}
                            {showDeleted ? 'Back to active users' : `View deleted (${deletedCount})`}
                        </button>
                        <input
                            type="text"
                            placeholder="Search users..."
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            style={{
                                padding: '10px 15px',
                                border: '2px solid var(--border)',
                                borderRadius: '8px',
                                fontSize: '14px',
                                minWidth: '250px',
                            }}
                        />
                    </div>
                </div>

                <div
                    style={{
                        background: 'white',
                        borderRadius: '12px',
                        boxShadow: 'var(--shadow)',
                        overflow: 'hidden',
                    }}
                >
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                            <thead>
                                <tr style={{ background: 'var(--light)' }}>
                                    <th style={{ padding: '12px 20px', textAlign: 'left', fontSize: '12px', fontWeight: '600', color: 'var(--gray)' }}>User</th>
                                    <th style={{ padding: '12px 20px', textAlign: 'left', fontSize: '12px', fontWeight: '600', color: 'var(--gray)' }}>Email</th>
                                    <th style={{ padding: '12px 20px', textAlign: 'left', fontSize: '12px', fontWeight: '600', color: 'var(--gray)' }}>Role</th>
                                    <th style={{ padding: '12px 20px', textAlign: 'left', fontSize: '12px', fontWeight: '600', color: 'var(--gray)' }}>School ID</th>
                                    <th style={{ padding: '12px 20px', textAlign: 'center', fontSize: '12px', fontWeight: '600', color: 'var(--gray)' }}>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredUsers.length === 0 ? (
                                    <tr>
                                        <td colSpan="5" style={{ textAlign: 'center', padding: '40px', color: 'var(--gray)' }}>
                                            <i className="fas fa-users" style={{ fontSize: '48px', display: 'block', marginBottom: '15px', color: 'var(--border)' }}></i>
                                            {showDeleted ? 'No deleted users' : 'No users found'}
                                        </td>
                                    </tr>
                                ) : (
                                    filteredUsers.map((user) => {
                                        const isDeleted = user.status === 'deleted';
                                        return (
                                            <tr key={user.id} style={{ borderBottom: '1px solid var(--border)', opacity: isDeleted ? 0.7 : 1 }}>
                                                <td style={{ padding: '12px 20px' }}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                                        <div
                                                            style={{
                                                                width: '35px',
                                                                height: '35px',
                                                                borderRadius: '50%',
                                                                background: isDeleted ? 'var(--gray)' : 'var(--primary)',
                                                                color: 'white',
                                                                display: 'flex',
                                                                alignItems: 'center',
                                                                justifyContent: 'center',
                                                                fontWeight: '600',
                                                                fontSize: '14px',
                                                            }}
                                                        >
                                                            {(user.fullName || user.firstName || 'U')[0].toUpperCase()}
                                                        </div>
                                                        <span style={{ fontWeight: '500' }}>
                                                            {user.fullName || user.firstName || 'Unknown'}
                                                            {isDeleted && (
                                                                <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--danger)', fontWeight: 700 }}>
                                                                    (deleted)
                                                                </span>
                                                            )}
                                                        </span>
                                                    </div>
                                                </td>
                                                <td style={{ padding: '12px 20px', color: 'var(--gray)' }}>
                                                    {user.email || 'N/A'}
                                                </td>
                                                <td style={{ padding: '12px 20px' }}>
                                                    <select
                                                        value={user.role || 'user'}
                                                        onChange={(e) => handleRoleChange(user.id, e.target.value)}
                                                        disabled={isDeleted}
                                                        style={{
                                                            padding: '4px 10px',
                                                            border: '2px solid var(--border)',
                                                            borderRadius: '6px',
                                                            fontSize: '12px',
                                                            background: 'white',
                                                            opacity: isDeleted ? 0.5 : 1,
                                                            cursor: isDeleted ? 'not-allowed' : 'pointer',
                                                        }}
                                                    >
                                                        <option value="user">User</option>
                                                        <option value="admin">Admin</option>
                                                        <option value="teacher">Teacher</option>
                                                        <option value="student">Student</option>
                                                        <option value="super-admin">Super Admin</option>
                                                    </select>
                                                </td>
                                                <td style={{ padding: '12px 20px', fontSize: '13px', color: 'var(--gray)' }}>
                                                    {user.schoolId || user.school_id || 'N/A'}
                                                </td>
                                                <td style={{ padding: '12px 20px', textAlign: 'center' }}>
                                                    {isDeleted ? (
                                                        <button
                                                            onClick={() => handleRestoreUser(user.id)}
                                                            style={{
                                                                padding: '5px 12px',
                                                                background: 'var(--success)',
                                                                color: 'white',
                                                                border: 'none',
                                                                borderRadius: '6px',
                                                                cursor: 'pointer',
                                                                fontSize: '12px',
                                                                transition: 'all 0.3s',
                                                            }}
                                                            onMouseEnter={(e) => (e.currentTarget.style.opacity = '0.8')}
                                                            onMouseLeave={(e) => (e.currentTarget.style.opacity = '1')}
                                                        >
                                                            <i className="fas fa-undo"></i> Restore
                                                        </button>
                                                    ) : (
                                                        <button
                                                            onClick={() => handleDeleteUser(user.id)}
                                                            style={{
                                                                padding: '5px 12px',
                                                                background: 'var(--danger)',
                                                                color: 'white',
                                                                border: 'none',
                                                                borderRadius: '6px',
                                                                cursor: 'pointer',
                                                                fontSize: '12px',
                                                                transition: 'all 0.3s',
                                                            }}
                                                            onMouseEnter={(e) => (e.currentTarget.style.opacity = '0.8')}
                                                            onMouseLeave={(e) => (e.currentTarget.style.opacity = '1')}
                                                        >
                                                            <i className="fas fa-trash"></i> Delete
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </Layout>
    );
}
