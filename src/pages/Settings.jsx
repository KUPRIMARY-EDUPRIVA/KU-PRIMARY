// src/pages/Settings.jsx
import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { getSupabaseClient } from '../services/supabaseAuth';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';
import { showAppNotice } from '../utils/appNotice';

// ─────────────────────────────────────────────────────────────
// The real tables. Copilot renamed these during Phase 4/5.
// Order matters: users is most common, then teachers, then students.
// ─────────────────────────────────────────────────────────────
const PROFILE_TABLES = [
  'edupriva_users',
  'edupriva_teachers',
  'edupriva_students',
];

export default function Settings() {
  const navigate = useNavigate();
  const { currentUser, userData, updateUserData } = useAuth();
  const { isOnline, saveToIndexedDB, getFromIndexedDB } = useSync();

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState('profile');
  const [userProfile, setUserProfile] = useState(null);
  const [imagePreview, setImagePreview] = useState(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [usingCachedData, setUsingCachedData] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const fileInputRef = useRef(null);

  const CLOUDINARY_CLOUD_NAME = process.env.REACT_APP_CLOUDINARY_CLOUD_NAME || 'your-cloud-name';
  const CLOUDINARY_UPLOAD_PRESET = process.env.REACT_APP_CLOUDINARY_UPLOAD_PRESET || 'school_profile';

  const [profileForm, setProfileForm] = useState({
    firstName: '', lastName: '', email: '', phone: '', role: '', schoolId: ''
  });

  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '', newPassword: '', confirmPassword: ''
  });

  const [deleteConfirm, setDeleteConfirm] = useState('');

  // ─────────────────────────────────────────────────────────
  // Load profile from Supabase
  // ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (currentUser) loadUserProfile();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.uid, isOnline]);

  const loadUserProfile = async () => {
    if (!currentUser) return;
    setLoading(true);
    try {
      const supabaseId = currentUser.uid || currentUser.id;
      const supabaseEmail = (currentUser.email || userData?.email || '').toLowerCase();

      // Try cache first
      const cached = await getFromIndexedDB('user_profile', supabaseId);
      if (cached) {
        setUserProfile(cached);
        populateFormData(cached);
        setUsingCachedData(true);
        setLoading(false);
      }

      if (!isOnline) return;
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      // Look for the profile row in any of the three tables,
      // matching by email first (most stable across migrations),
      // then by UUID as a fallback.
      for (const table of PROFILE_TABLES) {
        let row = null;

        if (supabaseEmail) {
          const { data: byEmail, error: emailErr } = await supabase
            .from(table)
            .select('firestore_id, document')
            .ilike('document->>email', supabaseEmail)
            .maybeSingle();
          if (emailErr) {
            console.warn(`[Settings] ${table} email lookup error:`, emailErr.message);
          } else if (byEmail) {
            row = byEmail;
          }
        }

        if (!row && supabaseId) {
          const { data: byId, error: idErr } = await supabase
            .from(table)
            .select('firestore_id, document')
            .eq('firestore_id', supabaseId)
            .maybeSingle();
          if (idErr) {
            console.warn(`[Settings] ${table} id lookup error:`, idErr.message);
          } else if (byId) {
            row = byId;
          }
        }

        if (row?.document) {
          const doc = row.document;
          // Remember where we found the row so subsequent writes hit the
          // correct key, even if the ID differs from the auth UUID.
          doc.__profileTable = table;
          doc.__profileRowId = row.firestore_id;
          setUserProfile(doc);
          populateFormData(doc);
          setUsingCachedData(false);
          await saveToIndexedDB('user_profile', { ...doc, uid: supabaseId });
          return;
        }
      }

      console.warn('[Settings] No profile row found for', { supabaseId, supabaseEmail });
    } catch (error) {
      console.error('Error loading user profile:', error);
      showNotification('Failed to load profile: ' + error.message, 'error');
    } finally {
      setLoading(false);
    }
  };

  const populateFormData = (data) => {
    setProfileForm({
      firstName: data.firstName || data.fullName?.split(' ')[0] || '',
      lastName: data.lastName || data.fullName?.split(' ').slice(1).join(' ') || '',
      email: data.email || currentUser?.email || '',
      phone: data.phone || '',
      role: data.role || 'user',
      schoolId: data.schoolId || data.school_id || ''
    });
    setImagePreview(data.profileImageUrl || data.photoURL || null);
  };

  const handleProfileChange = (e) => {
    const { id, value } = e.target;
    setProfileForm(prev => ({ ...prev, [id]: value }));
  };

  const handlePasswordChange = (e) => {
    const { id, value } = e.target;
    setPasswordForm(prev => ({ ...prev, [id]: value }));
  };

  const handleImageUpload = () => {
    if (!isOnline) {
      showNotification('You are offline. Please connect to the internet to upload a photo.', 'warning');
      return;
    }
    fileInputRef.current.click();
  };

  const uploadToCloudinary = async (file) => new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    formData.append('folder', `profiles/${currentUser?.uid || 'user'}`);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, true);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        setUploadProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status === 200) resolve(JSON.parse(xhr.responseText).secure_url);
      else reject(new Error('Upload failed'));
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.send(formData);
  });

  /**
   * Patch (or create) the user's profile row.
   *
   *   1. If we loaded a profile earlier, we know its table + row ID — update that row directly.
   *   2. Otherwise, look up by email first, then by UUID.
   *   3. If nothing is found, create a new row in edupriva_users so the
   *      Settings page works for migrated accounts that never got a profile.
   */
  const patchProfileDoc = async (supabase, supabaseId, patch, email = '') => {
    const lowerEmail = String(email || currentUser?.email || userData?.email || '').toLowerCase();

    // Fast path: update the row we already loaded
    if (userProfile?.__profileTable && userProfile?.__profileRowId) {
      const { data: current, error: readErr } = await supabase
        .from(userProfile.__profileTable)
        .select('document')
        .eq('firestore_id', userProfile.__profileRowId)
        .maybeSingle();
      if (readErr) throw readErr;
      if (current) {
        const merged = { ...(current.document || {}), ...patch };
        const { error: updErr } = await supabase
          .from(userProfile.__profileTable)
          .update({ document: merged })
          .eq('firestore_id', userProfile.__profileRowId);
        if (updErr) throw updErr;
        return { table: userProfile.__profileTable, merged };
      }
    }

    // Search path: email first, then UUID, across all three tables
    for (const table of PROFILE_TABLES) {
      let row = null;

      if (lowerEmail) {
        const { data: byEmail, error: emailErr } = await supabase
          .from(table)
          .select('firestore_id, document')
          .ilike('document->>email', lowerEmail)
          .maybeSingle();
        if (emailErr) console.warn(`[Settings] ${table} email lookup error:`, emailErr.message);
        else if (byEmail) row = byEmail;
      }

      if (!row && supabaseId) {
        const { data: byId, error: idErr } = await supabase
          .from(table)
          .select('firestore_id, document')
          .eq('firestore_id', supabaseId)
          .maybeSingle();
        if (idErr) console.warn(`[Settings] ${table} id lookup error:`, idErr.message);
        else if (byId) row = byId;
      }

      if (row?.document) {
        const merged = { ...(row.document || {}), ...patch };
        const { error: updErr } = await supabase
          .from(table)
          .update({ document: merged })
          .eq('firestore_id', row.firestore_id);
        if (updErr) throw updErr;

        setUserProfile((prev) => ({
          ...(prev || {}),
          ...merged,
          __profileTable: table,
          __profileRowId: row.firestore_id,
        }));

        return { table, merged };
      }
    }

    // Create fallback: nothing found anywhere.
    // Pull provider metadata from the auth mapping so we populate a
    // sensible profile instead of a blank one.
    const newId = supabaseId;
    let providerData = null;
    try {
      const { data: mappingRow } = await supabase
        .from('edupriva_auth_user_map')
        .select('provider_data')
        .eq('auth_user_id', newId)
        .maybeSingle();
      if (Array.isArray(mappingRow?.provider_data)) {
        providerData = mappingRow.provider_data[0] || null;
      }
    } catch (mappingErr) {
      console.warn('[Settings] auth mapping lookup failed:', mappingErr.message);
    }

    const providerName = providerData?.displayName || '';
    const providerPhoto = providerData?.photoURL || '';
    const providerPhone = providerData?.phoneNumber || '';

    const baseDoc = {
      uid: newId,
      email: lowerEmail,
      fullName:
        patch.fullName ||
        providerName ||
        currentUser?.user_metadata?.full_name ||
        lowerEmail,
      firstName: patch.firstName || '',
      lastName: patch.lastName || '',
      phone: patch.phone || providerPhone || '',
      profileImageUrl: patch.profileImageUrl || providerPhoto || '',
      role: patch.role || userData?.role || currentUser?.user_metadata?.role || 'user',
      schoolId: patch.schoolId || userData?.schoolId || userProfile?.schoolId || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...patch,
    };

    const { error: insertErr } = await supabase
      .from('edupriva_users')
      .insert({
        source_project: userData?.sourceProject || 'ku',
        firestore_id: newId,
        school_id: baseDoc.schoolId,
        document: baseDoc,
      });
    if (insertErr) throw insertErr;

    setUserProfile((prev) => ({
      ...(prev || {}),
      ...baseDoc,
      __profileTable: 'edupriva_users',
      __profileRowId: newId,
    }));

    return { table: 'edupriva_users', merged: baseDoc };
  };

  const handleFileChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { showNotification('Image must be less than 2MB', 'error'); return; }
    const validTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!validTypes.includes(file.type)) {
      showNotification('Please upload a valid image (JPEG, PNG, GIF, WEBP)', 'error');
      return;
    }

    setSaving(true); setUploadProgress(0);
    try {
      const downloadUrl = await uploadToCloudinary(file);
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');
      const supabaseId = currentUser.uid || currentUser.id;

      const result = await patchProfileDoc(
        supabase,
        supabaseId,
        {
          profileImageUrl: downloadUrl,
          updatedAt: new Date().toISOString(),
        },
        currentUser?.email || userData?.email || ''
      );
      if (!result) throw new Error('Profile update failed.');

      setImagePreview(downloadUrl);
      setUserProfile(prev => ({ ...prev, profileImageUrl: downloadUrl }));
      await saveToIndexedDB('user_profile', { ...userProfile, profileImageUrl: downloadUrl, uid: supabaseId });
      showNotification('Profile photo uploaded successfully!', 'success');
    } catch (error) {
      console.error('Error uploading image:', error);
      showNotification('Failed to upload image: ' + error.message, 'error');
    } finally {
      setSaving(false); setUploadProgress(0); e.target.value = '';
    }
  };

  const handleSaveProfile = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const updates = {
        firstName: profileForm.firstName.trim(),
        lastName: profileForm.lastName.trim(),
        phone: profileForm.phone.trim(),
        fullName: `${profileForm.firstName.trim()} ${profileForm.lastName.trim()}`,
        updatedAt: new Date().toISOString(),
      };

      if (isOnline) {
        const supabase = getSupabaseClient();
        if (!supabase) throw new Error('Supabase is not configured.');
        const supabaseId = currentUser.uid || currentUser.id;

        const result = await patchProfileDoc(
          supabase,
          supabaseId,
          updates,
          currentUser?.email || userData?.email || ''
        );
        if (!result) throw new Error('Profile update failed.');

        // Sync to Supabase Auth metadata
        await supabase.auth.updateUser({
          data: { full_name: updates.fullName }
        });

        showNotification('Profile updated successfully!', 'success');
      } else {
        await saveToIndexedDB('user_profile', { ...userProfile, ...updates, uid: currentUser?.uid });
        showNotification('Profile saved offline - will sync when online', 'info');
      }

      setUserProfile(prev => ({ ...prev, ...updates }));
      await updateUserData(updates);
    } catch (error) {
      console.error('Error saving profile:', error);
      showNotification('Failed to save profile: ' + error.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  // ─────────────────────────────────────────────────────────
  // Password change via Supabase
  // ─────────────────────────────────────────────────────────
  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (saving) return;

    const { newPassword, confirmPassword } = passwordForm;
    if (newPassword.length < 6) { showNotification('Password must be at least 6 characters', 'error'); return; }
    if (newPassword !== confirmPassword) { showNotification('Passwords do not match', 'error'); return; }
    if (!isOnline) { showNotification('You are offline. Please connect to the internet to change password.', 'warning'); return; }

    setSaving(true);
    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');

      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;

      setShowPasswordModal(false);
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
      showNotification('Password changed successfully!', 'success');
    } catch (error) {
      console.error('Error changing password:', error);
      let msg = 'Failed to change password. ';
      if (error.message?.toLowerCase().includes('weak')) msg = 'New password is too weak.';
      else if (error.message?.toLowerCase().includes('session')) msg = 'Session expired. Please log in again.';
      else msg += error.message;
      showNotification(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  // ─────────────────────────────────────────────────────────
  // Delete account via Supabase
  // ─────────────────────────────────────────────────────────
  const handleDeleteAccount = async () => {
    if (deleteConfirm !== 'DELETE') { showNotification('Please type DELETE to confirm', 'warning'); return; }
    if (!isOnline) { showNotification('You are offline. Please connect to the internet to delete account.', 'warning'); return; }
    if (!window.confirm('Are you sure you want to delete your account? This action cannot be undone!')) return;

    setSaving(true);
    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error('Supabase is not configured.');
      const supabaseId = currentUser.uid || currentUser.id;

      await patchProfileDoc(
        supabase,
        supabaseId,
        {
          status: 'deleted',
          deletedAt: new Date().toISOString(),
        },
        currentUser?.email || userData?.email || ''
      );

      await supabase.auth.signOut();
      showNotification('Account marked for deletion. Signed out.', 'success');
      setTimeout(() => navigate('/login'), 2000);
    } catch (error) {
      console.error('Error deleting account:', error);
      showNotification('Failed to delete account: ' + error.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const showNotification = (message, type = 'info') => showAppNotice(message, type);

  if (loading) return <LoadingSpinner fullScreen text="Loading settings..." />;

  return (
    <Layout title="Settings">
      <div className="settings-container">
        {usingCachedData && isOnline && (
          <div className="cached-indicator">
            <i className="fas fa-database"></i>
            <span>Showing cached data. Syncing in background...</span>
          </div>
        )}
        <div className="settings-card">
          <div className="settings-header">
            <div>
              <h2><i className="fas fa-cog"></i> Settings</h2>
              <div className="user-email">{currentUser?.email}</div>
            </div>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <span style={{ padding: '4px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: '600', background: 'var(--surface-subtle)', color: userProfile?.role === 'admin' ? 'var(--success)' : 'var(--brand-primary)' }}>
                {userProfile?.role || 'User'}
              </span>
              <span style={{ padding: '4px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: '600', background: 'var(--surface-subtle)', color: isOnline ? 'var(--success)' : 'var(--warning)' }}>
                <i className={`fas ${isOnline ? 'fa-wifi' : 'fa-wifi-slash'}`}></i> {isOnline ? 'Online' : 'Offline'}
              </span>
            </div>
          </div>

          <div className="settings-tabs">
            <button className={`settings-tab ${activeTab === 'profile' ? 'active' : ''}`} onClick={() => setActiveTab('profile')}>
              <i className="fas fa-user"></i> Profile
            </button>
            <button className={`settings-tab ${activeTab === 'security' ? 'active' : ''}`} onClick={() => setActiveTab('security')}>
              <i className="fas fa-lock"></i> Security
            </button>
            <button className={`settings-tab ${activeTab === 'danger' ? 'active' : ''}`} onClick={() => setActiveTab('danger')}>
              <i className="fas fa-exclamation-triangle"></i> Danger Zone
            </button>
          </div>

          <div className="settings-body">
            <div className={`settings-section ${activeTab === 'profile' ? 'active' : ''}`}>
              <div className="profile-avatar-section">
                <div className="profile-avatar">
                  {imagePreview ? <img src={imagePreview} alt="Profile" /> : (
                    <div className="avatar-placeholder">{profileForm.firstName?.[0] || profileForm.lastName?.[0] || 'U'}</div>
                  )}
                  <div className="upload-overlay" onClick={handleImageUpload}>
                    <i className="fas fa-camera"></i> Upload
                  </div>
                </div>
                <div className="avatar-info">
                  <h4>{profileForm.firstName} {profileForm.lastName}</h4>
                  <p>{currentUser?.email}</p>
                  <button className="btn btn-primary btn-sm" onClick={handleImageUpload} style={{ marginTop: '8px' }}>
                    <i className="fas fa-upload"></i> Change Photo
                  </button>
                  {uploadProgress > 0 && uploadProgress < 100 && (
                    <div className="upload-progress">
                      <div className="progress-bar" style={{ width: `${uploadProgress}%` }}></div>
                    </div>
                  )}
                </div>
              </div>

              <input type="file" ref={fileInputRef} accept="image/*" style={{ display: 'none' }} onChange={handleFileChange} />

              <form onSubmit={(e) => { e.preventDefault(); handleSaveProfile(); }}>
                <div className="form-row">
                  <div className="form-group">
                    <label>First Name <span className="required">*</span></label>
                    <input type="text" id="firstName" value={profileForm.firstName} onChange={handleProfileChange} required />
                  </div>
                  <div className="form-group">
                    <label>Last Name <span className="required">*</span></label>
                    <input type="text" id="lastName" value={profileForm.lastName} onChange={handleProfileChange} required />
                  </div>
                </div>
                <div className="form-row">
                  <div className="form-group">
                    <label>Email Address</label>
                    <input type="email" id="email" value={profileForm.email} disabled />
                    <div style={{ fontSize: '12px', color: 'var(--gray)', marginTop: '4px' }}>Email cannot be changed here. Contact administrator.</div>
                  </div>
                  <div className="form-group">
                    <label>Phone Number</label>
                    <input type="tel" id="phone" value={profileForm.phone} onChange={handleProfileChange} placeholder="Enter phone number" />
                  </div>
                </div>
                <div className="form-row">
                  <div className="form-group">
                    <label>Role</label>
                    <input type="text" id="role" value={profileForm.role} disabled />
                  </div>
                  <div className="form-group">
                    <label>School ID</label>
                    <input type="text" id="schoolId" value={profileForm.schoolId} disabled />
                  </div>
                </div>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary" disabled={saving}>
                    {saving ? 'Saving...' : (<><i className="fas fa-save"></i> Save Changes</>)}
                  </button>
                </div>
              </form>
            </div>

            <div className={`settings-section ${activeTab === 'security' ? 'active' : ''}`}>
              <div className="password-section">
                <h3 style={{ marginBottom: '15px', color: 'var(--secondary)' }}>
                  <i className="fas fa-key"></i> Change Password
                </h3>
                <p style={{ color: 'var(--gray)', fontSize: '14px', marginBottom: '20px' }}>
                  Change your password regularly to keep your account secure.
                </p>
                <button className="btn btn-warning" onClick={() => setShowPasswordModal(true)} disabled={!isOnline}>
                  <i className="fas fa-lock"></i> Change Password
                </button>
                {!isOnline && (
                  <div style={{ fontSize: '12px', color: 'var(--warning)', marginTop: '8px' }}>
                    <i className="fas fa-info-circle"></i> You need to be online to change password.
                  </div>
                )}
              </div>
            </div>

            <div className={`settings-section ${activeTab === 'danger' ? 'active' : ''}`}>
              <div className="danger-zone">
                <h4><i className="fas fa-exclamation-triangle"></i> Delete Account</h4>
                <p>Once you delete your account, there is no going back. Please be certain.</p>
                <div className="delete-input">
                  <input type="text" placeholder='Type "DELETE" to confirm' value={deleteConfirm} onChange={(e) => setDeleteConfirm(e.target.value)} />
                  <button className="btn btn-danger" onClick={handleDeleteAccount} disabled={!isOnline || saving}>
                    <i className="fas fa-trash"></i> Delete Account
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className={`modal-overlay ${showPasswordModal ? 'active' : ''}`}>
        <div className="modal">
          <div className="modal-header">
            <h2>Change Password</h2>
            <button className="modal-close" onClick={() => setShowPasswordModal(false)}>
              <i className="fas fa-times"></i>
            </button>
          </div>
          <form onSubmit={handleChangePassword}>
            <div className="form-group">
              <label>New Password <span className="required">*</span></label>
              <input type="password" id="newPassword" value={passwordForm.newPassword} onChange={handlePasswordChange} required placeholder="Minimum 6 characters" />
            </div>
            <div className="form-group">
              <label>Confirm New Password <span className="required">*</span></label>
              <input type="password" id="confirmPassword" value={passwordForm.confirmPassword} onChange={handlePasswordChange} required />
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-outline" onClick={() => setShowPasswordModal(false)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? 'Updating...' : 'Update Password'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Layout>
  );
}
