// src/pages/SchoolProfile.jsx
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { LEVEL_CLASSES, LEVEL_DISPLAY_NAMES } from '../utils/constants';
import { db } from '../firebase';
import { fetchNetlifyFunction } from '../services/netlifyApi';
import { normalizeRole, isSchoolAdminRole } from '../utils/roles';
import {
    doc, getDoc, updateDoc, collection, query, where, getDocs,
    setDoc, serverTimestamp
} from 'firebase/firestore';
import Layout from '../components/Layout/Layout';
import LoadingSpinner from '../components/Common/LoadingSpinner';

import { showAppNotice } from '../utils/appNotice';
import { AuditLogService } from '../services/auditService';

// ---------------------------------------------------------------------------
// Payment types
//
// PAYBILL:
//   - BusinessShortCode (== PartyB) = the Paybill number
//   - Passkey is for the Paybill
//   - TransactionType = CustomerPayBillOnline
//
// TILL (Buy Goods):
//   - BusinessShortCode = Store / Head Office number (NOT the till itself)
//   - PartyB = the Till number
//   - Passkey is for the Store / Head Office number
//   - TransactionType = CustomerBuyGoodsOnline
//
// The UI therefore needs to collect BOTH the store number and the till
// number when a school is on Till.
// ---------------------------------------------------------------------------
const PAYMENT_TYPES = [
    {
        value: 'paybill',
        label: 'Paybill',
        icon: 'fa-file-invoice-dollar',
        description: "Parents pay via the school's Paybill number",
        shortcodeLabel: 'Paybill Number',
        shortcodePlaceholder: 'e.g. 174379',
        shortcodeHelp: 'The Paybill (Business Short Code) parents pay into. 5–7 digits.',
    },
    {
        value: 'till',
        label: 'Till / Buy Goods',
        icon: 'fa-cash-register',
        description: "Parents pay at the school's Buy Goods Till",
        shortcodeLabel: 'Store / Head Office Number',
        shortcodePlaceholder: 'e.g. 123456',
        shortcodeHelp:
            'The Store / Head Office number linked to your Till. This is NOT the till number itself — it is the "parent" short code Safaricom issued for the store.',
    },
];

const getPaymentTypeMeta = (value) =>
    PAYMENT_TYPES.find((p) => p.value === value) || PAYMENT_TYPES[0];

const DARAJA_FIELDS = [
    {
        key: 'consumerKey',
        label: 'Consumer Key',
        placeholder: 'e.g. 3fA9b...',
        help: 'From your Daraja app on developer.safaricom.co.ke',
    },
    {
        key: 'consumerSecret',
        label: 'Consumer Secret',
        placeholder: 'e.g. kQ8zW...',
        help: 'Keep this secret — never share it publicly',
        secret: true,
    },
    {
        key: 'passkey',
        label: 'Lipa na M-Pesa Passkey',
        placeholder: 'e.g. bfb279f9...',
        help: 'Provided by Safaricom with your Paybill / Till',
        secret: true,
    },
    {
        key: 'initiatorName',
        label: 'Initiator Name (optional)',
        placeholder: 'e.g. testapi',
        help: 'Only required if you plan to use B2C payouts',
    },
    {
        key: 'initiatorPassword',
        label: 'Initiator Password (optional)',
        placeholder: '••••••••',
        help: 'Only required if you plan to use B2C payouts',
        secret: true,
    },
    {
        key: 'callbackUrl',
        label: 'Callback URL (optional)',
        placeholder: 'https://yourdomain.com/api/mpesa-callback',
        help: 'Leave blank to use the platform default',
    },
    {
        key: 'environment',
        label: 'Environment',
        placeholder: '',
        help: 'Sandbox for testing, Production for live payments',
        type: 'select',
        options: [
            { value: 'sandbox', label: 'Sandbox (testing)' },
            { value: 'production', label: 'Production (live)' },
        ],
    },
];

// ---------------------------------------------------------------------------
// Chatbot cache invalidation (unchanged)
// ---------------------------------------------------------------------------
async function invalidateChatbotCache({ currentUser, schoolId, prefixes = [] }) {
    try {
        if (!currentUser) return;
        const token = await currentUser.getIdToken();
        await fetchNetlifyFunction('chatbot-cache-invalidate', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ prefixes }),
        });
    } catch (e) {
        console.warn('Chatbot cache invalidation failed:', e);
    }
}

// ---------------------------------------------------------------------------
// Cloudinary unsigned upload (unchanged)
// ---------------------------------------------------------------------------
const CLOUDINARY_CLOUD_NAME = process.env.REACT_APP_CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_UPLOAD_PRESET = process.env.REACT_APP_CLOUDINARY_UPLOAD_PRESET;

async function uploadToCloudinary(file, folder) {
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_UPLOAD_PRESET) {
        throw new Error(
            'Cloudinary is not configured. Set REACT_APP_CLOUDINARY_CLOUD_NAME and ' +
            'REACT_APP_CLOUDINARY_UPLOAD_PRESET.'
        );
    }
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    if (folder) formData.append('folder', folder);

    const res = await fetch(
        `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/auto/upload`,
        { method: 'POST', body: formData }
    );
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloudinary upload failed (${res.status}): ${text || res.statusText}`);
    }
    const json = await res.json();
    if (!json.secure_url) {
        throw new Error('Cloudinary response missing secure_url');
    }
    return json.secure_url;
}

function loadImageFromFile(file) {
    const objectUrl = URL.createObjectURL(file);
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve({ image, objectUrl });
        image.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('The selected image could not be opened.'));
        };
        image.src = objectUrl;
    });
}

// ---------------------------------------------------------------------------
// Canvas-based background removal (unchanged)
// ---------------------------------------------------------------------------
function removeBackgroundFloodFill(canvas, options = {}) {
    const { threshold = 205, tolerance = 48, feather = true } = options;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const { width, height } = canvas;
    const imageData = ctx.getImageData(0, 0, width, height);
    const { data } = imageData;

    const totalPixels = width * height;
    const visited = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);
    let head = 0;
    let tail = 0;

    const passesThreshold = (idx) => {
        const o = idx * 4;
        const r = data[o];
        const g = data[o + 1];
        const b = data[o + 2];
        const a = data[o + 3];
        if (a === 0) return true;
        return (
            Math.min(r, g, b) >= threshold
            && Math.max(r, g, b) - Math.min(r, g, b) <= tolerance
        );
    };

    const enqueue = (idx) => {
        if (idx < 0 || idx >= totalPixels) return;
        if (visited[idx]) return;
        if (!passesThreshold(idx)) return;
        visited[idx] = 1;
        queue[tail++] = idx;
    };

    for (let x = 0; x < width; x += 1) {
        enqueue(x);
        enqueue((height - 1) * width + x);
    }
    for (let y = 1; y < height - 1; y += 1) {
        enqueue(y * width);
        enqueue(y * width + (width - 1));
    }

    while (head < tail) {
        const idx = queue[head++];
        const x = idx % width;
        if (x > 0) enqueue(idx - 1);
        if (x < width - 1) enqueue(idx + 1);
        if (idx >= width) enqueue(idx - width);
        if (idx < totalPixels - width) enqueue(idx + width);
    }

    for (let i = 0; i < totalPixels; i += 1) {
        if (visited[i]) data[i * 4 + 3] = 0;
    }

    if (feather) {
        for (let y = 1; y < height - 1; y += 1) {
            for (let x = 1; x < width - 1; x += 1) {
                const idx = y * width + x;
                if (visited[idx]) continue;
                const o = idx * 4;
                if (data[o + 3] === 0) continue;
                if (
                    visited[idx - 1] || visited[idx + 1] ||
                    visited[idx - width] || visited[idx + width]
                ) {
                    data[o + 3] = Math.round(data[o + 3] * 0.55);
                }
            }
        }
    }

    ctx.putImageData(imageData, 0, 0);
}

function makeWorkingCanvas(image, maxEdge = 1400) {
    const ratio = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
    const w = Math.max(1, Math.round(image.naturalWidth * ratio));
    const h = Math.max(1, Math.round(image.naturalHeight * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, w, h);
    return canvas;
}

function cropCanvas(sourceCanvas, rect) {
    const { x, y, w, h } = rect;
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(w));
    out.height = Math.max(1, Math.round(h));
    const ctx = out.getContext('2d');
    ctx.drawImage(sourceCanvas, x, y, w, h, 0, 0, out.width, out.height);
    return out;
}

function canvasToFile(canvas, baseName, mimeType = 'image/png') {
    return new Promise((resolve, reject) => {
        canvas.toBlob(
            (blob) => {
                if (!blob) return reject(new Error('Canvas encoding failed.'));
                const ext = mimeType === 'image/png' ? 'png' : 'jpg';
                resolve(new File([blob], `${baseName}.${ext}`, { type: mimeType }));
            },
            mimeType,
            0.92
        );
    });
}

async function manageSchoolAdmins(currentUser, action, details = {}) {
    const token = await currentUser.getIdToken();
    const response = await fetchNetlifyFunction('manage-school-admins', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ action, ...details }),
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(result.error || 'Administrator operation failed.');
    }
    return result;
}

// ===========================================================================
// Branding image modal (unchanged)
// ===========================================================================
function BrandingImageModal({
    open,
    kind,
    file,
    onCancel,
    onUpload,
    showNotification,
}) {
    const [processing, setProcessing] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState('');

    const [removeBg, setRemoveBg] = useState(true);
    const [threshold, setThreshold] = useState(205);
    const [tolerance, setTolerance] = useState(48);

    const originalCanvasRef = useRef(null);
    const cleanedCanvasRef = useRef(null);
    const previewCanvasRef = useRef(null);

    const [cropRect, setCropRect] = useState(null);
    const [zoom, setZoom] = useState(1);

    const dragRef = useRef({ active: false, startX: 0, startY: 0, startCrop: null });

    useEffect(() => {
        if (!open || !file) return;
        let cancelled = false;
        setError('');
        setProcessing(true);
        (async () => {
            try {
                const { image, objectUrl } = await loadImageFromFile(file);
                if (cancelled) {
                    URL.revokeObjectURL(objectUrl);
                    return;
                }
                const working = makeWorkingCanvas(image, 1400);
                URL.revokeObjectURL(objectUrl);
                originalCanvasRef.current = working;
                setCropRect({ x: 0, y: 0, w: working.width, h: working.height });
                setZoom(1);
                setProcessing(false);
            } catch (e) {
                if (!cancelled) {
                    setError(e.message || 'Could not open image.');
                    setProcessing(false);
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [open, file]);

    useEffect(() => {
        if (!open) return;
        if (!originalCanvasRef.current) return;
        const src = originalCanvasRef.current;
        const working = document.createElement('canvas');
        working.width = src.width;
        working.height = src.height;
        working.getContext('2d').drawImage(src, 0, 0);
        if (removeBg) {
            removeBackgroundFloodFill(working, { threshold, tolerance });
        }
        cleanedCanvasRef.current = working;
        drawPreview();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, removeBg, threshold, tolerance]);

    const drawPreview = useCallback(() => {
        const canvas = previewCanvasRef.current;
        const cleaned = cleanedCanvasRef.current;
        if (!canvas || !cleaned) return;
        const ctx = canvas.getContext('2d');
        const dpr = window.devicePixelRatio || 1;
        const cssW = canvas.clientWidth || 480;
        const cssH = canvas.clientHeight || 340;
        if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
            canvas.width = Math.max(1, Math.floor(cssW * dpr));
            canvas.height = Math.max(1, Math.floor(cssH * dpr));
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);

        const tile = 8;
        for (let y = 0; y < cssH; y += tile) {
            for (let x = 0; x < cssW; x += tile) {
                const on = ((x / tile) + (y / tile)) % 2 === 0;
                ctx.fillStyle = on ? 'var(--surface-subtle)' : 'var(--surface-subtle)';
                ctx.fillRect(x, y, tile, tile);
            }
        }

        const fitScale = Math.min(cssW / cleaned.width, cssH / cleaned.height) * zoom;
        const drawW = cleaned.width * fitScale;
        const drawH = cleaned.height * fitScale;
        const offX = (cssW - drawW) / 2;
        const offY = (cssH - drawH) / 2;
        ctx.drawImage(cleaned, offX, offY, drawW, drawH);

        if (cropRect) {
            const cx = offX + cropRect.x * fitScale;
            const cy = offY + cropRect.y * fitScale;
            const cw = cropRect.w * fitScale;
            const ch = cropRect.h * fitScale;
            ctx.save();
            ctx.fillStyle = 'color-mix(in srgb, var(--brand-dark) 55%, transparent)';
            ctx.beginPath();
            ctx.rect(0, 0, cssW, cssH);
            ctx.rect(cx, cy, cw, ch);
            ctx.fill('evenodd');
            ctx.restore();
            ctx.strokeStyle = 'var(--brand-primary)';
            ctx.lineWidth = 2;
            ctx.strokeRect(cx, cy, cw, ch);

            const hs = 8;
            ctx.fillStyle = 'var(--brand-primary)';
            [[cx, cy], [cx + cw, cy], [cx, cy + ch], [cx + cw, cy + ch]].forEach(([hx, hy]) => {
                ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
            });
        }
    }, [cropRect, zoom]);

    useEffect(() => {
        drawPreview();
    }, [drawPreview]);
    useEffect(() => {
        const onResize = () => drawPreview();
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, [drawPreview]);

    const toCanvasCoords = (e) => {
        const canvas = previewCanvasRef.current;
        if (!canvas) return { x: 0, y: 0, scale: 1, offX: 0, offY: 0 };
        const cleaned = cleanedCanvasRef.current;
        const rect = canvas.getBoundingClientRect();
        const cssW = rect.width;
        const cssH = rect.height;
        const fitScale = Math.min(cssW / cleaned.width, cssH / cleaned.height) * zoom;
        const drawW = cleaned.width * fitScale;
        const drawH = cleaned.height * fitScale;
        const offX = (cssW - drawW) / 2;
        const offY = (cssH - drawH) / 2;
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        return {
            x: (px - offX) / fitScale,
            y: (py - offY) / fitScale,
            scale: fitScale,
            offX,
            offY,
        };
    };

    const onPointerDown = (e) => {
        if (!cropRect) return;
        const p = toCanvasCoords(e);
        if (p.x < cropRect.x || p.x > cropRect.x + cropRect.w) return;
        if (p.y < cropRect.y || p.y > cropRect.y + cropRect.h) return;
        dragRef.current = {
            active: true,
            startX: p.x,
            startY: p.y,
            startCrop: { ...cropRect },
        };
        e.currentTarget.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e) => {
        if (!dragRef.current.active) return;
        const p = toCanvasCoords(e);
        const dx = p.x - dragRef.current.startX;
        const dy = p.y - dragRef.current.startY;
        const cleaned = cleanedCanvasRef.current;
        const sc = dragRef.current.startCrop;
        const nx = Math.max(0, Math.min(cleaned.width - sc.w, sc.x + dx));
        const ny = Math.max(0, Math.min(cleaned.height - sc.h, sc.y + dy));
        setCropRect({ x: nx, y: ny, w: sc.w, h: sc.h });
    };

    const onPointerUp = () => {
        dragRef.current.active = false;
    };

    const resetCrop = () => {
        const c = cleanedCanvasRef.current;
        if (!c) return;
        setCropRect({ x: 0, y: 0, w: c.width, h: c.height });
    };

    const shrinkCrop = (factor) => {
        const c = cleanedCanvasRef.current;
        if (!c || !cropRect) return;
        const nw = Math.max(20, cropRect.w * factor);
        const nh = Math.max(20, cropRect.h * factor);
        setCropRect({
            x: cropRect.x + (cropRect.w - nw) / 2,
            y: cropRect.y + (cropRect.h - nh) / 2,
            w: nw,
            h: nh,
        });
    };

    const handleUpload = async () => {
        if (!cleanedCanvasRef.current || !cropRect) return;
        setUploading(true);
        setError('');
        try {
            const cropped = cropCanvas(cleanedCanvasRef.current, cropRect);
            const baseName = `${kind || 'branding'}-${Date.now()}`;
            const outFile = await canvasToFile(cropped, baseName, 'image/png');
            await onUpload(outFile);
        } catch (e) {
            console.error('Branding upload failed:', e);
            setError(e.message || 'Upload failed.');
        } finally {
            setUploading(false);
        }
    };

    if (!open) return null;

    const title = kind === 'stamp' ? 'Prepare School Stamp' : 'Prepare Principal Signature';

    return (
        <div
            className="modal-overlay active"
            onClick={(e) => {
                if (e.target === e.currentTarget && !uploading) onCancel();
            }}
        >
            <div className="modal" style={{ maxWidth: 920, width: '94vw' }}>
                <div className="modal-header">
                    <h2>{title}</h2>
                    <button
                        className="modal-close"
                        onClick={() => {
                            if (!uploading) onCancel();
                        }}
                    >
                        <i className="fas fa-times"></i>
                    </button>
                </div>

                <p style={{ color: 'var(--gray)', fontSize: 13, marginTop: -6, marginBottom: 14 }}>
                    Remove the paper background, crop to the ink area, and zoom in.
                    The transparent PNG is what will be saved.
                </p>

                <div
                    style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                        gap: 12,
                        padding: 12,
                        marginBottom: 12,
                        background: 'var(--surface)',
                        borderRadius: 10,
                        border: '1px solid var(--border)',
                    }}
                >
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                        <input
                            type="checkbox"
                            checked={removeBg}
                            onChange={(e) => setRemoveBg(e.target.checked)}
                        />
                        Remove background
                    </label>

                    <div>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--secondary)', marginBottom: 4 }}>
                            Lightness threshold ({threshold})
                        </div>
                        <input
                            type="range"
                            min="120"
                            max="245"
                            step="1"
                            value={threshold}
                            disabled={!removeBg}
                            onChange={(e) => setThreshold(parseInt(e.target.value, 10))}
                            style={{ width: '100%' }}
                        />
                    </div>

                    <div>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--secondary)', marginBottom: 4 }}>
                            Neutrality tolerance ({tolerance})
                        </div>
                        <input
                            type="range"
                            min="4"
                            max="120"
                            step="1"
                            value={tolerance}
                            disabled={!removeBg}
                            onChange={(e) => setTolerance(parseInt(e.target.value, 10))}
                            style={{ width: '100%' }}
                        />
                    </div>

                    <div>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--secondary)', marginBottom: 4 }}>
                            Zoom ({zoom.toFixed(2)}×)
                        </div>
                        <input
                            type="range"
                            min="1"
                            max="4"
                            step="0.05"
                            value={zoom}
                            onChange={(e) => setZoom(parseFloat(e.target.value))}
                            style={{ width: '100%' }}
                        />
                    </div>
                </div>

                <div
                    style={{
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        overflow: 'hidden',
                        position: 'relative',
                    }}
                >
                    <canvas
                        ref={previewCanvasRef}
                        style={{
                            width: '100%',
                            height: 340,
                            display: 'block',
                            cursor: dragRef.current.active ? 'grabbing' : 'grab',
                            touchAction: 'none',
                        }}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={onPointerUp}
                    />
                    {processing && (
                        <div
                            style={{
                                position: 'absolute',
                                inset: 0,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: 'color-mix(in srgb, var(--surface) 70%, transparent)',
                                fontWeight: 600,
                                color: 'var(--secondary)',
                            }}
                        >
                            Processing…
                        </div>
                    )}
                </div>

                {error && (
                    <div
                        style={{
                            marginTop: 10,
                            padding: 10,
                            borderRadius: 8,
                            background: 'var(--surface-subtle)',
                            color: 'var(--danger)',
                            fontSize: 13,
                        }}
                    >
                        {error}
                    </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                    <button className="btn btn-outline" onClick={resetCrop}>
                        <i className="fas fa-expand"></i> Reset crop
                    </button>
                    <button className="btn btn-outline" onClick={() => shrinkCrop(0.85)}>
                        <i className="fas fa-search-plus"></i> Tighten crop
                    </button>
                </div>

                <div className="modal-footer">
                    <button
                        className="btn btn-outline"
                        onClick={() => {
                            if (!uploading) onCancel();
                        }}
                        disabled={uploading}
                    >
                        Cancel
                    </button>
                    <button
                        className="btn btn-primary"
                        onClick={handleUpload}
                        disabled={uploading || processing}
                    >
                        {uploading ? (
                            <>
                                <span className="loading-spinner" style={spinnerStyle}></span>
                                Uploading…
                            </>
                        ) : (
                            <>
                                <i className="fas fa-cloud-upload-alt"></i> Apply & Upload
                            </>
                        )}
                    </button>
                </div>
            </div>
        </div>
    );
}

export default function SchoolProfile() {
    const { currentUser, userData, userRole } = useAuth();
    const canManageProfile = isSchoolAdminRole(userRole || userData?.role);
    const { isOnline, saveToIndexedDB, getFromIndexedDB, addToSyncQueue } = useSync();

    const [schoolData, setSchoolData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [savingDaraja, setSavingDaraja] = useState(false);
    const [admins, setAdmins] = useState([]);
    const [teachers, setTeachers] = useState([]);
    const [activeTab, setActiveTab] = useState('general');
    const [usingCachedData, setUsingCachedData] = useState(false);

    const [darajaConfigured, setDarajaConfigured] = useState(false);
    const [darajaShortcode, setDarajaShortcode] = useState('');
    // NEW: till number (only used when paymentType === 'till')
    const [darajaTillNumber, setDarajaTillNumber] = useState('');
    const [darajaEnvironment, setDarajaEnvironment] = useState('sandbox');
    const [darajaPaymentType, setDarajaPaymentType] = useState('paybill');
    const [darajaUpdatedAt, setDarajaUpdatedAt] = useState(null);
    const [showResetConfirm, setShowResetConfirm] = useState(false);
    const [isReplacing, setIsReplacing] = useState(false);

    const [showAdminModal, setShowAdminModal] = useState(false);

    const [darajaForm, setDarajaForm] = useState({
        consumerKey: process.env.REACT_APP_MPESA_CONSUMER_KEY || '',
        consumerSecret:
            process.env.REACT_APP_MPESA_CONSUMER_SECRET ||
            process.env.REACT_APP_MPESA_SECRET_KEY ||
            '',
        paymentType: 'paybill',
        shortcode: process.env.REACT_APP_MPESA_SHORTCODE || '',
        tillNumber: '', // only relevant when paymentType === 'till'
        passkey: process.env.REACT_APP_MPESA_PASSKEY || '',
        initiatorName: process.env.REACT_APP_MPESA_INITIATOR_NAME || '',
        initiatorPassword: '',
        callbackUrl: '',
        environment: process.env.REACT_APP_MPESA_ENVIRONMENT || 'sandbox',
    });

    const [formData, setFormData] = useState({
        name: '',
        schoolType: 'secondary',
        curriculum: 'cbc',
        highestLevel: 'lower-secondary',
        motto: '',
        about: '',
        country: '',
        city: '',
        state: '',
        postalCode: '',
        address: '',
        phone: '',
        email: '',
        website: '',
        academicStart: '',
        academicEnd: '',
        numTerms: 3,
        currentTerm: 1,
        gradingSystem: 'competency',
        coreSubjects: '',
        optionalSubjects: '',
        termStart: '',
        nextTermStart: '',
        currentTermEnd: '',
        language: 'en',
        timezone: 'UTC+3',
        dateFormat: 'DD/MM/YYYY',
        timeFormat: '12h',
        enableNotifications: true,
        enableSMS: true,
        enableBackup: true,
    });

    const [useCustomClasses, setUseCustomClasses] = useState(false);
    const [customClasses, setCustomClasses] = useState([]);
    const [newClassLevel, setNewClassLevel] = useState('lower-primary');
    const [newClassBase, setNewClassBase] = useState('Grade 1');
    const [newClassLabel, setNewClassLabel] = useState('');

    const [useCustomSubjects, setUseCustomSubjects] = useState(false);
    const [customSubjects, setCustomSubjects] = useState([]);
    const [newSubjectLevel, setNewSubjectLevel] = useState('lower-primary');
    const [newSubjectName, setNewSubjectName] = useState('');

    const fileInputRef = useRef(null);
    const stampInputRef = useRef(null);
    const principalSignatureInputRef = useRef(null);
    const stampCameraInputRef = useRef(null);
    const principalSignatureCameraInputRef = useRef(null);

    const [brandingModal, setBrandingModal] = useState({
        open: false,
        kind: null,
        file: null,
    });

    const availableLevels = [
        { value: 'pre-primary', label: 'Pre-Primary' },
        { value: 'lower-primary', label: 'Lower Primary' },
        { value: 'upper-primary', label: 'Upper Primary' },
        { value: 'junior-school', label: 'Junior School' },
        { value: 'senior-school', label: 'Senior School' },
    ];

    const resolveClassesForDisplay = () => {
        if (useCustomClasses && customClasses.length > 0) {
            return customClasses.map((c) => ({
                className: c.className,
                level: c.level,
                levelDisplay: LEVEL_DISPLAY_NAMES[c.level] || c.level,
                isCustom: true,
            }));
        }
        const rows = [];
        Object.keys(LEVEL_CLASSES).forEach((level) => {
            (LEVEL_CLASSES[level] || []).forEach((className) => {
                rows.push({
                    className,
                    level,
                    levelDisplay: LEVEL_DISPLAY_NAMES[level] || level,
                    isCustom: false,
                });
            });
        });
        return rows;
    };

    useEffect(() => {
        if (currentUser && userData) {
            loadSchoolData();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentUser, userData, isOnline]);

    const loadSchoolData = async () => {
        setLoading(true);
        try {
            const schoolId = userData?.schoolId;
            if (!schoolId) throw new Error('No school found for this user');

            const cachedSchool = await getFromIndexedDB('school_data', schoolId);
            if (cachedSchool) {
                setSchoolData(cachedSchool);
                populateFormData(cachedSchool);
                setDarajaConfigured(!!cachedSchool.darajaConfigured);
                setIsReplacing(false);
                setDarajaShortcode(cachedSchool.paybillNumber || cachedSchool.darajaShortcode || '');
                setDarajaTillNumber(cachedSchool.darajaTillNumber || '');
                setDarajaPaymentType(cachedSchool.darajaPaymentType || 'paybill');
                setDarajaEnvironment(cachedSchool.darajaEnvironment || 'sandbox');
                setDarajaUpdatedAt(cachedSchool.darajaUpdatedAt || null);
                setUsingCachedData(true);
                if (canManageProfile) await loadAdmins(schoolId);
                setLoading(false);
            }

            if (isOnline) {
                const schoolDoc = await getDoc(doc(db, 'schools', schoolId));
                if (schoolDoc.exists()) {
                    const data = schoolDoc.data();
                    setSchoolData({ id: schoolDoc.id, ...data });
                    populateFormData(data);
                    setDarajaConfigured(!!data.darajaConfigured);
                    setIsReplacing(false);
                    setDarajaShortcode(data.paybillNumber || data.darajaShortcode || '');
                    setDarajaTillNumber(data.darajaTillNumber || '');
                    setDarajaPaymentType(data.darajaPaymentType || 'paybill');
                    setDarajaEnvironment(data.darajaEnvironment || 'sandbox');
                    setDarajaUpdatedAt(data.darajaUpdatedAt || null);
                    setUsingCachedData(false);
                    await saveToIndexedDB('school_data', { id: schoolId, ...data });
                    if (canManageProfile) await loadAdmins(schoolId);
                } else {
                    throw new Error('School not found');
                }
            }
        } catch (error) {
            console.error('Error loading school data:', error);
            showNotification('Failed to load school data: ' + error.message, 'error');
        } finally {
            setLoading(false);
        }
    };

    const populateFormData = (data) => {
        setFormData({
            name: data.schoolName || data.name || '',
            schoolType: data.schoolType || 'secondary',
            curriculum: data.curriculum || 'cbc',
            highestLevel: data.highestLevel || data.level || 'lower-secondary',
            motto: data.motto || '',
            about: data.about || '',
            country: data.country || '',
            city: data.city || '',
            state: data.state || '',
            postalCode: data.postalCode || '',
            address: data.address || '',
            phone: data.phone || '',
            email: data.email || '',
            website: data.website || '',
            academicStart: data.academicYear?.start || '',
            academicEnd: data.academicYear?.end || '',
            numTerms: data.numTerms || 3,
            currentTerm: data.currentTerm || 1,
            gradingSystem: data.gradingSystem || 'competency',
            coreSubjects: data.coreSubjects ? data.coreSubjects.join(', ') : '',
            optionalSubjects: data.optionalSubjects ? data.optionalSubjects.join(', ') : '',
            termStart: data.termStart || '',
            nextTermStart: data.nextTermStart || '',
            currentTermEnd: data.currentTermEnd || '',
            language: data.language || 'en',
            timezone: data.timezone || 'UTC+3',
            dateFormat: data.dateFormat || 'DD/MM/YYYY',
            timeFormat: data.timeFormat || '12h',
            enableNotifications: data.enableNotifications !== false,
            enableSMS: data.enableSMS !== false,
            enableBackup: data.enableBackup !== false,
        });
        setUseCustomClasses(!!data.useCustomClasses);
        setCustomClasses(data.customClasses || []);
        setUseCustomSubjects(!!data.useCustomSubjects);
        setCustomSubjects(data.customSubjects || []);
    };

    const loadAdmins = async (schoolId) => {
        try {
            if (!isOnline) {
                const cachedAdmins = await getFromIndexedDB('admins_cache', schoolId);
                if (cachedAdmins) {
                    setAdmins(cachedAdmins.filter((person) => person.role !== 'teacher'));
                    setTeachers(cachedAdmins.filter((person) => person.role === 'teacher'));
                    return;
                }
            }
            const [adminSnapshot, teacherSnapshot] = await Promise.all([
                getDocs(
                    query(
                        collection(db, 'users'),
                        where('schoolId', '==', schoolId),
                        where('role', 'in', [
                            'admin', 'user', 'school_admin', 'principal', 'super-admin',
                            'headteacher', 'deputy-headteacher', 'accountant', 'finance', 'staff',
                        ])
                    )
                ),
                getDocs(
                    query(
                        collection(db, 'users'),
                        where('schoolId', '==', schoolId),
                        where('role', '==', 'teacher')
                    )
                ),
            ]);
            const adminList = [];
            adminSnapshot.forEach((d) => adminList.push({ id: d.id, ...d.data() }));
            const teacherList = [];
            teacherSnapshot.forEach((d) => teacherList.push({ id: d.id, ...d.data() }));
            setAdmins(adminList);
            setTeachers(teacherList);
            await saveToIndexedDB('admins_cache', [...adminList, ...teacherList]);
        } catch (error) {
            console.error('Error loading admins:', error);
            const cachedAdmins = await getFromIndexedDB('admins_cache', schoolId);
            if (cachedAdmins) {
                setAdmins(cachedAdmins.filter((person) => person.role !== 'teacher'));
                setTeachers(cachedAdmins.filter((person) => person.role === 'teacher'));
            } else {
                showNotification('Failed to load administrators', 'error');
            }
        }
    };

    const handleInputChange = (e) => {
        const { id, value, type, checked } = e.target;
        setFormData((prev) => ({
            ...prev,
            [id]: type === 'checkbox' ? checked : value,
        }));
    };

    const handleDarajaChange = (e) => {
        const { id, value } = e.target;
        setDarajaForm((prev) => ({ ...prev, [id]: value }));
    };

    const handleSave = async () => {
        if (saving) return;
        setSaving(true);
        try {
            const schoolId = userData?.schoolId;
            if (!schoolId) throw new Error('No school found');

            const updatedData = {
                schoolType: formData.schoolType,
                curriculum: formData.curriculum,
                highestLevel: formData.highestLevel,
                motto: formData.motto.trim(),
                about: formData.about.trim(),
                country: formData.country.trim(),
                city: formData.city.trim(),
                state: formData.state.trim(),
                postalCode: formData.postalCode.trim(),
                address: formData.address.trim(),
                phone: formData.phone.trim(),
                email: formData.email.trim(),
                website: formData.website.trim(),
                academicYear: { start: formData.academicStart, end: formData.academicEnd },
                numTerms: parseInt(formData.numTerms, 10),
                currentTerm: parseInt(formData.currentTerm, 10),
                gradingSystem: formData.gradingSystem,
                coreSubjects: formData.coreSubjects.split(',').map((s) => s.trim()).filter(Boolean),
                optionalSubjects: formData.optionalSubjects.split(',').map((s) => s.trim()).filter(Boolean),
                termStart: formData.termStart,
                nextTermStart: formData.nextTermStart,
                currentTermEnd: formData.currentTermEnd,
                language: formData.language,
                timezone: formData.timezone,
                dateFormat: formData.dateFormat,
                timeFormat: formData.timeFormat,
                enableNotifications: formData.enableNotifications,
                enableSMS: formData.enableSMS,
                enableBackup: formData.enableBackup,
                useCustomClasses,
                customClasses,
                useCustomSubjects,
                customSubjects,
                updatedAt: new Date().toISOString(),
            };

            if (isOnline) {
                await updateDoc(doc(db, 'schools', schoolId), updatedData);
                const changedFields = Object.keys(updatedData).filter(
                    (key) =>
                        key !== 'updatedAt' &&
                        JSON.stringify(schoolData?.[key]) !== JSON.stringify(updatedData[key])
                );
                if (changedFields.length) {
                    await AuditLogService.logAction(
                        schoolId,
                        {
                            uid: currentUser?.uid,
                            fullName: userData?.fullName,
                            email: currentUser?.email,
                            role: userRole,
                        },
                        'SCHOOL_SETTINGS_UPDATED',
                        { entityId: schoolId, message: 'School profile updated', changedFields }
                    );
                }

                invalidateChatbotCache({
                    currentUser,
                    schoolId,
                    prefixes: [`school_info:${schoolId}:`],
                });

                showNotification('School profile saved successfully!', 'success');
            } else {
                await addToSyncQueue('schools', 'update', { id: schoolId, ...updatedData });
                showNotification('School profile saved offline - will sync when online', 'info');
            }

            setSchoolData((prev) => ({ ...prev, ...updatedData }));
            await saveToIndexedDB('school_data', { id: schoolId, ...updatedData });
        } catch (error) {
            console.error('Error saving school data:', error);
            showNotification('Failed to save school profile: ' + error.message, 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleSaveDaraja = async () => {
        if (savingDaraja) return;

        const paymentType = darajaForm.paymentType === 'till' ? 'till' : 'paybill';

        // Required fields differ per payment type:
        //  - Paybill: consumerKey, consumerSecret, shortcode, passkey
        //  - Till:    consumerKey, consumerSecret, shortcode (Store/HO),
        //             tillNumber, passkey
        const required = ['consumerKey', 'consumerSecret', 'shortcode', 'passkey'];
        if (paymentType === 'till') required.push('tillNumber');

        for (const key of required) {
            if (!darajaForm[key]?.trim()) {
                showNotification(`Please fill in all required fields (missing: ${key})`, 'warning');
                return;
            }
        }

        const trimmedShortcode = darajaForm.shortcode.trim();
        const trimmedTillNumber = darajaForm.tillNumber?.trim() || '';

        // Shortcode is always 5–7 digits (Paybill number OR Store/HO number).
        if (!/^\d{5,7}$/.test(trimmedShortcode)) {
            showNotification(
                paymentType === 'till'
                    ? 'Store / Head Office number must be 5–7 digits.'
                    : 'Paybill number must be 5–7 digits.',
                'warning'
            );
            return;
        }

        // Till number is 5–7 digits and MUST be different from the store number.
        if (paymentType === 'till') {
            if (!/^\d{5,7}$/.test(trimmedTillNumber)) {
                showNotification('Till number must be 5–7 digits.', 'warning');
                return;
            }
            if (trimmedTillNumber === trimmedShortcode) {
                showNotification(
                    'The Till number must be different from the Store / Head Office number. ' +
                    'The Store number is the "parent" shortcode; the Till is where parents pay.',
                    'warning'
                );
                return;
            }
        }

        if (!isOnline) {
            showNotification('You must be online to save Daraja credentials', 'warning');
            return;
        }

        setSavingDaraja(true);
        try {
            const schoolId = userData?.schoolId;
            if (!schoolId) throw new Error('No school found');

            // Persist to the private Daraja doc. For Paybill we explicitly
            // clear tillNumber so a stale value can't leak into future STK
            // pushes; for Till we store both.
            const darajaDoc = {
                consumerKey: darajaForm.consumerKey.trim(),
                consumerSecret: darajaForm.consumerSecret.trim(),
                paymentType,
                shortcode: trimmedShortcode,
                tillNumber: paymentType === 'till' ? trimmedTillNumber : '',
                passkey: darajaForm.passkey.trim(),
                initiatorName: darajaForm.initiatorName?.trim() || '',
                initiatorPassword: darajaForm.initiatorPassword?.trim() || '',
                callbackUrl: darajaForm.callbackUrl?.trim() || '',
                environment: darajaForm.environment || 'sandbox',
                updatedAt: serverTimestamp(),
                updatedBy: currentUser?.uid || '',
            };
            await setDoc(
                doc(db, 'schools', schoolId, 'private', 'daraja'),
                darajaDoc,
                { merge: true }
            );

            // Public (non-secret) mirror used by the UI to render state.
            await updateDoc(doc(db, 'schools', schoolId), {
                darajaConfigured: true,
                darajaPaymentType: paymentType,
                darajaEnvironment: darajaForm.environment || 'sandbox',
                darajaShortcode: trimmedShortcode,
                darajaTillNumber: paymentType === 'till' ? trimmedTillNumber : '',
                // Back-compat field used elsewhere in the app.
                paybillNumber: paymentType === 'paybill' ? trimmedShortcode : '',
                darajaUpdatedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });

            invalidateChatbotCache({
                currentUser,
                schoolId,
                prefixes: [`school_info:${schoolId}:`],
            });

            setDarajaConfigured(true);
            setIsReplacing(false);
            setDarajaPaymentType(paymentType);
            setDarajaShortcode(trimmedShortcode);
            setDarajaTillNumber(paymentType === 'till' ? trimmedTillNumber : '');
            setDarajaEnvironment(darajaForm.environment || 'sandbox');
            setDarajaUpdatedAt(new Date().toISOString());
            setDarajaForm({
                consumerKey: '',
                consumerSecret: '',
                paymentType,
                shortcode: '',
                tillNumber: '',
                passkey: '',
                initiatorName: '',
                initiatorPassword: '',
                callbackUrl: '',
                environment: darajaForm.environment || 'sandbox',
            });

            showNotification('Daraja credentials saved securely', 'success');
        } catch (error) {
            console.error('Error saving Daraja credentials:', error);
            showNotification('Failed to save Daraja credentials: ' + error.message, 'error');
        } finally {
            setSavingDaraja(false);
        }
    };

    const handleResetDarajaForm = () => {
        setShowResetConfirm(false);

        setDarajaForm({
            consumerKey: '',
            consumerSecret: '',
            paymentType: darajaPaymentType || 'paybill',
            shortcode: darajaShortcode || '',
            tillNumber: darajaTillNumber || '',
            passkey: '',
            initiatorName: '',
            initiatorPassword: '',
            callbackUrl: '',
            environment: darajaEnvironment || 'sandbox',
        });

        setIsReplacing(true);

        showNotification(
            'Enter your new Daraja credentials below. The old ones will stop working as soon as you click Save.',
            'info'
        );
    };

    // ============================================================
    // Logo upload
    // ============================================================
    const handleLogoUpload = () => {
        if (!isOnline) {
            showNotification('You are offline. Please connect to the internet to upload a logo.', 'warning');
            return;
        }
        fileInputRef.current.click();
    };

    const handleFileChange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
            showNotification('Image must be less than 5MB', 'error');
            e.target.value = '';
            return;
        }
        const schoolId = userData?.schoolId;
        if (!schoolId) return;
        setSaving(true);
        try {
            const secureUrl = await uploadToCloudinary(file, `schools/${schoolId}/branding`);
            await updateDoc(doc(db, 'schools', schoolId), {
                logoUrl: secureUrl,
                updatedAt: new Date().toISOString(),
            });
            setSchoolData((prev) => ({ ...prev, logoUrl: secureUrl }));
            showNotification('Logo uploaded successfully!', 'success');
        } catch (error) {
            console.error('Error uploading logo:', error);
            showNotification('Failed to upload logo: ' + error.message, 'error');
        } finally {
            setSaving(false);
            e.target.value = '';
        }
    };

    // ============================================================
    // Stamp + signature
    // ============================================================
    const handleStampUpload = (inputRef = stampInputRef) => {
        if (!isOnline) {
            showNotification('You must be online to upload a stamp.', 'warning');
            return;
        }
        inputRef.current?.click();
    };

    const handlePrincipalSignatureUpload = (inputRef = principalSignatureInputRef) => {
        if (!isOnline) {
            showNotification('You must be online to upload a signature.', 'warning');
            return;
        }
        inputRef.current?.click();
    };

    const handleStampFileChange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        setBrandingModal({ open: true, kind: 'stamp', file });
        e.target.value = '';
    };

    const handlePrincipalSignatureFileChange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        setBrandingModal({ open: true, kind: 'signature', file });
        e.target.value = '';
    };

    const closeBrandingModal = () => setBrandingModal({ open: false, kind: null, file: null });

    const uploadBrandingImage = async (processedFile) => {
        const schoolId = userData?.schoolId;
        if (!schoolId) throw new Error('No school selected.');
        const { kind } = brandingModal;
        setSaving(true);
        try {
            const secureUrl = await uploadToCloudinary(processedFile, `schools/${schoolId}/branding`);
            const field = kind === 'stamp' ? 'stampUrl' : 'principalSignatureUrl';
            await updateDoc(doc(db, 'schools', schoolId), {
                [field]: secureUrl,
                updatedAt: new Date().toISOString(),
            });
            setSchoolData((prev) => ({ ...prev, [field]: secureUrl }));
            showNotification(
                kind === 'stamp'
                    ? 'Stamp uploaded successfully!'
                    : 'Principal signature uploaded successfully!',
                'success'
            );
            closeBrandingModal();
        } catch (error) {
            console.error('Branding upload failed:', error);
            showNotification('Failed to upload: ' + error.message, 'error');
            throw error;
        } finally {
            setSaving(false);
        }
    };

    // ---- Admins (unchanged) ----
    const handleAddAdmin = async (e) => {
        e.preventDefault();
        const form = e.target;
        const firstName = form.adminFirstName.value.trim();
        const lastName = form.adminLastName.value.trim();
        const email = form.adminEmail.value.trim();
        const role = form.adminRole.value;
        const phone = form.adminPhone.value.trim();

        if (!firstName || !lastName || !email) {
            showNotification('Please fill in all required fields', 'error');
            return;
        }
        const schoolId = userData?.schoolId;
        if (!schoolId) return;
        setSaving(true);
        try {
            if (!isOnline) {
                showNotification('You are offline. Please connect to the internet to add an admin.', 'warning');
                setSaving(false);
                return;
            }
            await manageSchoolAdmins(currentUser, 'add-admin', {
                email,
                role,
                firstName,
                lastName,
                phone,
            });
            await loadAdmins(schoolId);
            form.reset();
            setShowAdminModal(false);
            showNotification('Administrator added successfully!', 'success');
        } catch (error) {
            console.error('Error adding admin:', error);
            showNotification('Failed to add administrator: ' + error.message, 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleRemoveAdmin = async (targetUid) => {
        if (
            !window.confirm(
                'A deletion request will be sent to this account. Its owner must approve before the account and sign-in credentials are deleted. Continue?'
            )
        )
            return;
        const schoolId = userData?.schoolId;
        if (!schoolId) return;
        setSaving(true);
        try {
            if (!isOnline) {
                showNotification('You are offline. Please connect to the internet to remove an admin.', 'warning');
                setSaving(false);
                return;
            }
            await manageSchoolAdmins(currentUser, 'request-deletion', { targetUid });
            showNotification(
                'Deletion request sent. The account owner must approve it before removal.',
                'info'
            );
        } catch (error) {
            console.error('Error removing admin:', error);
            showNotification('Failed to remove administrator: ' + error.message, 'error');
        } finally {
            setSaving(false);
        }
    };

    const showNotification = (message, type = 'info') => {
        showAppNotice(message, type);
    };

    if (loading) return <LoadingSpinner fullScreen text="Loading school profile..." />;

    if (!canManageProfile) {
        return (
            <Layout title="School Profile">
                <div className="profile-card" style={{ padding: 24 }}>
                    <p>
                        Only an Admin or HeadTeacher can edit the school profile and manage
                        administrator accounts.
                    </p>
                </div>
            </Layout>
        );
    }

    const renderAdmins = () => {
        if (admins.length === 0) {
            return (
                <div
                    className="empty-state"
                    style={{
                        textAlign: 'center',
                        padding: 40,
                        color: 'var(--gray)',
                        gridColumn: '1 / -1',
                    }}
                >
                    <i
                        className="fas fa-users"
                        style={{
                            fontSize: 48,
                            display: 'block',
                            marginBottom: 15,
                            color: 'var(--border)',
                        }}
                    ></i>
                    <h3 style={{ color: 'var(--secondary)' }}>No Administrators Found</h3>
                    <p>Add administrators to help manage the school.</p>
                </div>
            );
        }
        return admins.map((admin) => (
            <div key={admin.id} className="admin-card">
                <div className="admin-avatar">
                    {admin.firstName?.[0] || 'A'}
                    {admin.lastName?.[0] || ''}
                </div>
                <div className="admin-info">
                    <div className="admin-name">
                        {admin.firstName || ''} {admin.lastName || ''}
                    </div>
                    <div className="admin-role">
                        {admin.role ? admin.role.replace('-', ' ').toUpperCase() : 'Staff'}
                    </div>
                    <div className="admin-email">{admin.email || ''}</div>
                </div>
                <div className="admin-actions">
                    {(admin.uid || admin.id) !== currentUser?.uid &&
                        (['admin', 'user', 'school-admin', 'principal', 'headteacher', 'deputy-headteacher', 'accountant', 'finance'].includes(
                            normalizeRole(admin.role)
                        ) ? (
                            <>
                                <button
                                    className="edit-admin"
                                    onClick={() =>
                                        showNotification('Edit admin functionality coming soon.', 'info')
                                    }
                                >
                                    <i className="fas fa-edit"></i>
                                </button>
                                <button
                                    className="remove-admin"
                                    onClick={() => handleRemoveAdmin(admin.uid || admin.id)}
                                >
                                    <i className="fas fa-trash"></i>
                                </button>
                            </>
                        ) : null)}
                    {(admin.uid || admin.id) === currentUser?.uid && (
                        <span style={{ fontSize: 11, color: 'var(--gray)' }}>(You)</span>
                    )}
                </div>
            </div>
        ));
    };

    const roleCounts = admins.reduce((counts, person) => {
        const role = normalizeRole(person.role);
        const category = ['user', 'school-admin', 'principal'].includes(role)
            ? 'admin'
            : role === 'finance'
            ? 'accountant'
            : role;
        counts[category] = (counts[category] || 0) + 1;
        return counts;
    }, {});

    // -------------------------------------------------------------------------
    // Finance tab
    // -------------------------------------------------------------------------
    const renderFinanceTab = () => {
        const isConfigured = darajaConfigured;
        const isReadOnly = isConfigured && !isReplacing;
        const isEditable = !isReadOnly;

        const currentPaymentType = darajaForm.paymentType === 'till' ? 'till' : 'paybill';
        const paymentTypeMeta = getPaymentTypeMeta(currentPaymentType);

        const requiredKeys = ['consumerKey', 'consumerSecret', 'shortcode', 'passkey'];
        if (currentPaymentType === 'till') requiredKeys.push('tillNumber');

        const allRequiredFilled = requiredKeys.every((k) => (darajaForm[k] || '').trim());

        const handleCancelReplace = () => {
            setIsReplacing(false);
            setDarajaForm({
                consumerKey: '',
                consumerSecret: '',
                paymentType: darajaPaymentType || 'paybill',
                shortcode: darajaShortcode || '',
                tillNumber: darajaTillNumber || '',
                passkey: '',
                initiatorName: '',
                initiatorPassword: '',
                callbackUrl: '',
                environment: darajaEnvironment || 'sandbox',
            });
        };

        return (
            <div className="form-section active">
                <div className="finance-settings-header">
                    <h3 style={{ fontSize: 18, color: 'var(--secondary)', marginBottom: 10 }}>
                        <i className="fas fa-key" style={{ color: 'var(--primary)' }}></i>{' '}
                        M-Pesa Daraja Credentials
                    </h3>
                    <p style={{ color: 'var(--gray)', fontSize: 14, marginBottom: 20 }}>
                        Enter the Daraja API credentials from your own Safaricom account.
                        We store them encrypted-at-rest in a private location that no client can
                        read back — not even you after saving.
                    </p>
                </div>

                {isReadOnly && (
                    <div
                        className="fee-info-box"
                        style={{ background: 'var(--surface-subtle)', borderLeftColor: 'var(--success)' }}
                    >
                        <h4 style={{ color: 'var(--success)' }}>
                            <i className="fas fa-check-circle"></i> Credentials Configured
                        </h4>
                        <ul>
                            <li>
                                <i className="fas fa-check-circle"></i>{' '}
                                <span>
                                    <strong>Payment Type:</strong>{' '}
                                    {darajaPaymentType === 'till' ? 'Till / Buy Goods' : 'Paybill'}
                                </span>
                            </li>
                            {darajaPaymentType === 'till' ? (
                                <>
                                    <li>
                                        <i className="fas fa-check-circle"></i>{' '}
                                        <span>
                                            <strong>Store / Head Office Number:</strong>{' '}
                                            {darajaShortcode}
                                        </span>
                                    </li>
                                    <li>
                                        <i className="fas fa-check-circle"></i>{' '}
                                        <span>
                                            <strong>Till Number:</strong> {darajaTillNumber}
                                        </span>
                                    </li>
                                </>
                            ) : (
                                <li>
                                    <i className="fas fa-check-circle"></i>{' '}
                                    <span>
                                        <strong>Paybill Number:</strong> {darajaShortcode}
                                    </span>
                                </li>
                            )}
                            <li>
                                <i className="fas fa-check-circle"></i>{' '}
                                <span>
                                    <strong>Environment:</strong> {darajaEnvironment}
                                </span>
                            </li>
                            {darajaUpdatedAt && (
                                <li>
                                    <i className="fas fa-clock"></i>
                                    <span>
                                        <strong>Last updated:</strong>{' '}
                                        {new Date(darajaUpdatedAt).toLocaleString()}
                                    </span>
                                </li>
                            )}
                            <li>
                                <i className="fas fa-lock"></i>
                                <span>
                                    Your keys are stored securely and cannot be viewed again. To
                                    rotate them, click <strong>Replace Credentials</strong> below.
                                </span>
                            </li>
                        </ul>
                    </div>
                )}

                {isReplacing && (
                    <div
                        style={{
                            background: 'var(--surface-subtle)',
                            color: 'var(--warning)',
                            borderLeft: '4px solid var(--border)',
                            borderRadius: 8,
                            padding: '12px 16px',
                            fontSize: 13,
                            marginBottom: 18,
                        }}
                    >
                        <i className="fas fa-triangle-exclamation"></i>{' '}
                        <strong>Replacing credentials.</strong> The old keys stay active until you
                        save the new ones. Nothing is interrupted for parents using M-Pesa right
                        now.
                    </div>
                )}

                {/* ---- Payment Type selector ---- */}
                <div className="form-group" style={{ marginBottom: 18 }}>
                    <label style={{ display: 'block', fontWeight: 600, marginBottom: 5 }}>
                        Payment Type <span className="required" style={{ color: 'var(--danger)' }}> *</span>
                    </label>

                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        {PAYMENT_TYPES.map((pt) => {
                            const selected = currentPaymentType === pt.value;
                            return (
                                <button
                                    key={pt.value}
                                    type="button"
                                    disabled={!isEditable}
                                    onClick={() =>
                                        setDarajaForm((prev) => ({
                                            ...prev,
                                            paymentType: pt.value,
                                            // Clear the irrelevant field when switching
                                            tillNumber: pt.value === 'paybill' ? '' : prev.tillNumber,
                                        }))
                                    }
                                    style={{
                                        flex: '1 1 180px',
                                        padding: '14px 16px',
                                        borderRadius: 10,
                                        border: selected
                                            ? '2px solid var(--primary)'
                                            : '2px solid var(--border)',
                                        background: selected ? 'var(--surface-subtle)' : 'white',
                                        color: selected ? 'var(--primary)' : 'var(--secondary)',
                                        cursor: isEditable ? 'pointer' : 'not-allowed',
                                        opacity: isEditable ? 1 : 0.6,
                                        textAlign: 'left',
                                        fontWeight: 600,
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 4,
                                    }}
                                >
                                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                        <i className={`fas ${pt.icon}`}></i>
                                        {pt.label}
                                    </span>
                                    <span
                                        style={{
                                            fontSize: 11,
                                            fontWeight: 400,
                                            color: 'var(--gray)',
                                        }}
                                    >
                                        {pt.description}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--gray)', marginTop: 6 }}>
                        Choose <strong>Paybill</strong> if parents key in a Paybill number, or{' '}
                        <strong>Till / Buy Goods</strong> if they pay at the school's till.
                    </div>
                </div>

                {/* ---- Shortcode / Store number (label changes with payment type) ---- */}
                <div className="form-group" style={{ marginBottom: 18 }}>
                    <label style={{ display: 'block', fontWeight: 600, marginBottom: 5 }}>
                        {paymentTypeMeta.shortcodeLabel}{' '}
                        <span className="required" style={{ color: 'var(--danger)' }}> *</span>
                    </label>
                    <input
                        type="text"
                        id="shortcode"
                        inputMode="numeric"
                        value={darajaForm.shortcode}
                        onChange={handleDarajaChange}
                        placeholder={!isEditable ? '••••••••••••' : paymentTypeMeta.shortcodePlaceholder}
                        disabled={!isEditable}
                        autoComplete="new-password"
                        style={!isEditable ? disabledFieldStyle : undefined}
                    />
                    <div style={{ fontSize: 12, color: 'var(--gray)', marginTop: 4 }}>
                        {paymentTypeMeta.shortcodeHelp}
                    </div>
                </div>

                {/* ---- Till Number (only shown for Till) ---- */}
                {currentPaymentType === 'till' && (
                    <div className="form-group" style={{ marginBottom: 18 }}>
                        <label style={{ display: 'block', fontWeight: 600, marginBottom: 5 }}>
                            Till Number{' '}
                            <span className="required" style={{ color: 'var(--danger)' }}> *</span>
                        </label>
                        <input
                            type="text"
                            id="tillNumber"
                            inputMode="numeric"
                            value={darajaForm.tillNumber || ''}
                            onChange={handleDarajaChange}
                            placeholder={!isEditable ? '••••••••••••' : 'e.g. 400200'}
                            disabled={!isEditable}
                            autoComplete="new-password"
                            style={!isEditable ? disabledFieldStyle : undefined}
                        />
                        <div style={{ fontSize: 12, color: 'var(--gray)', marginTop: 4 }}>
                            The Buy Goods Till Number parents pay into. Must differ from the
                            Store / Head Office number above. 5–7 digits.
                        </div>
                    </div>
                )}

                {/* ---- All other fields ---- */}
                {DARAJA_FIELDS.map((field) => {
                    const value = darajaForm[field.key] ?? '';

                    return (
                        <div className="form-group" key={field.key} style={{ marginBottom: 18 }}>
                            <label style={{ display: 'block', fontWeight: 600, marginBottom: 5 }}>
                                {field.label}
                                {requiredKeys.includes(field.key) && (
                                    <span className="required" style={{ color: 'var(--danger)' }}>
                                        {' '}
                                        *
                                    </span>
                                )}
                            </label>

                            {field.type === 'select' ? (
                                <select
                                    id={field.key}
                                    value={value || field.options[0]?.value || ''}
                                    onChange={handleDarajaChange}
                                    disabled={!isEditable}
                                    style={!isEditable ? disabledFieldStyle : undefined}
                                >
                                    {field.options.map((opt) => (
                                        <option key={opt.value} value={opt.value}>
                                            {opt.label}
                                        </option>
                                    ))}
                                </select>
                            ) : (
                                <input
                                    type={field.secret ? 'password' : 'text'}
                                    id={field.key}
                                    value={value}
                                    onChange={handleDarajaChange}
                                    placeholder={!isEditable ? '••••••••••••' : field.placeholder}
                                    disabled={!isEditable}
                                    autoComplete="new-password"
                                    style={!isEditable ? disabledFieldStyle : undefined}
                                />
                            )}

                            <div style={{ fontSize: 12, color: 'var(--gray)', marginTop: 4 }}>
                                {field.help}
                            </div>
                        </div>
                    );
                })}

                <div
                    style={{
                        display: 'flex',
                        gap: 12,
                        marginTop: 25,
                        paddingTop: 20,
                        borderTop: '1px solid var(--border)',
                        flexWrap: 'wrap',
                    }}
                >
                    {isEditable && (
                        <button
                            type="button"
                            className="btn btn-primary"
                            onClick={handleSaveDaraja}
                            disabled={savingDaraja || !isOnline || !allRequiredFilled}
                            title={
                                !allRequiredFilled
                                    ? 'Fill in all required fields for the selected payment type'
                                    : undefined
                            }
                            style={{
                                padding: '12px 24px',
                                border: 'none',
                                borderRadius: 8,
                                fontWeight: 600,
                                cursor: savingDaraja || !isOnline ? 'not-allowed' : 'pointer',
                                background: 'var(--primary)',
                                color: 'white',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 8,
                                opacity:
                                    savingDaraja || !isOnline || !allRequiredFilled ? 0.6 : 1,
                            }}
                        >
                            {savingDaraja ? (
                                <>
                                    <span className="loading-spinner" style={spinnerStyle}></span>
                                    Saving…
                                </>
                            ) : (
                                <>
                                    <i className="fas fa-save"></i> Save Credentials
                                </>
                            )}
                        </button>
                    )}

                    {isReplacing && (
                        <button
                            type="button"
                            className="btn btn-outline"
                            onClick={handleCancelReplace}
                            disabled={savingDaraja}
                            style={{
                                padding: '12px 24px',
                                borderRadius: 8,
                                fontWeight: 600,
                                background: 'transparent',
                                color: 'var(--secondary)',
                                border: '2px solid var(--border)',
                                cursor: 'pointer',
                            }}
                        >
                            Cancel
                        </button>
                    )}

                    {isReadOnly && (
                        <button
                            type="button"
                            className="btn btn-outline"
                            onClick={() => setShowResetConfirm(true)}
                            style={{
                                padding: '12px 24px',
                                borderRadius: 8,
                                fontWeight: 600,
                                background: 'transparent',
                                color: 'var(--danger)',
                                border: '2px solid var(--danger)',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 8,
                            }}
                        >
                            <i className="fas fa-rotate"></i> Replace Credentials
                        </button>
                    )}
                </div>

                {!isOnline && (
                    <div
                        style={{
                            marginTop: 15,
                            padding: 12,
                            background: 'var(--surface-subtle)',
                            color: 'var(--warning)',
                            borderRadius: 8,
                            fontSize: 13,
                        }}
                    >
                        <i className="fas fa-wifi-slash"></i> You must be online to save Daraja
                        credentials.
                    </div>
                )}

                {showResetConfirm && (
                    <div
                        className="modal-overlay active"
                        onClick={(e) => e.target === e.currentTarget && setShowResetConfirm(false)}
                    >
                        <div className="modal" style={{ maxWidth: 460 }}>
                            <div className="modal-header">
                                <h2>Replace Daraja Credentials?</h2>
                                <button
                                    className="modal-close"
                                    onClick={() => setShowResetConfirm(false)}
                                >
                                    <i className="fas fa-times"></i>
                                </button>
                            </div>
                            <p style={{ color: 'var(--gray)', fontSize: 14, lineHeight: 1.6 }}>
                                You will be asked to enter new credentials from scratch. The previous
                                keys will stay active until you save the new ones. No interruption to
                                parent payments.
                            </p>
                            <div className="modal-footer">
                                <button
                                    className="btn btn-outline"
                                    onClick={() => setShowResetConfirm(false)}
                                >
                                    Cancel
                                </button>
                                <button className="btn btn-danger" onClick={handleResetDarajaForm}>
                                    <i className="fas fa-rotate"></i> Replace Now
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        );
    };

    return (
        <Layout title="School Profile">
            <style>{styles}</style>

            {usingCachedData && isOnline && (
                <div style={cachedBannerStyle}>
                    <i className="fas fa-database"></i>
                    <span>Showing cached data. Syncing in background…</span>
                </div>
            )}

            <input
                type="file"
                ref={fileInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleFileChange}
            />
            <input
                type="file"
                ref={stampInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handleStampFileChange}
            />
            <input
                type="file"
                ref={principalSignatureInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={handlePrincipalSignatureFileChange}
            />
            <input
                type="file"
                ref={stampCameraInputRef}
                accept="image/*"
                capture="environment"
                style={{ display: 'none' }}
                onChange={handleStampFileChange}
            />
            <input
                type="file"
                ref={principalSignatureCameraInputRef}
                accept="image/*"
                capture="environment"
                style={{ display: 'none' }}
                onChange={handlePrincipalSignatureFileChange}
            />

            <BrandingImageModal
                open={brandingModal.open}
                kind={brandingModal.kind}
                file={brandingModal.file}
                onCancel={closeBrandingModal}
                onUpload={uploadBrandingImage}
                showNotification={showNotification}
            />

            <div className="profile-card">
                <div className="profile-header">
                    <div className="profile-avatar">
                        <img
                            src={
                                schoolData?.logoUrl ||
                                'https://ui-avatars.com/api/?name=School&background=1a237e&color=fff&size=120'
                            }
                            alt="School Logo"
                        />
                        <button className="upload-btn" onClick={handleLogoUpload} title="Upload Logo">
                            <i className="fas fa-camera"></i>
                        </button>
                    </div>
                    <div className="profile-info">
                        <h2>{schoolData?.schoolName || schoolData?.name || 'Unnamed School'}</h2>
                        <div className="school-id">
                            School ID: {schoolData?.schoolId || schoolData?.id || 'N/A'}
                        </div>
                        <span
                            className={`school-status ${schoolData?.subscriptionStatus || 'pending'}`}
                        >
                            {schoolData?.subscriptionStatus
                                ? schoolData.subscriptionStatus.charAt(0).toUpperCase() +
                                  schoolData.subscriptionStatus.slice(1)
                                : 'Pending'}
                        </span>
                    </div>
                </div>

                <div className="tabs">
                    {[
                        { key: 'general', icon: 'fa-info-circle', label: 'General' },
                        { key: 'address', icon: 'fa-map-marker-alt', label: 'Address' },
                        { key: 'academic', icon: 'fa-graduation-cap', label: 'Academic' },
                        { key: 'class-teachers', icon: 'fa-chalkboard-user', label: 'Class Teachers' },
                        { key: 'finance', icon: 'fa-key', label: 'Finance' },
                        { key: 'admins', icon: 'fa-users-cog', label: 'Admins' },
                        { key: 'settings', icon: 'fa-cog', label: 'Settings' },
                    ].map((tab) => (
                        <button
                            key={tab.key}
                            className={`tab ${activeTab === tab.key ? 'active' : ''}`}
                            onClick={() => setActiveTab(tab.key)}
                        >
                            <i className={`fas ${tab.icon}`}></i> {tab.label}
                        </button>
                    ))}
                </div>

                {activeTab === 'general' && (
                    <div className="form-section active">
                        <div className="form-row">
                            <div className="form-group">
                                <label>
                                    School Name <span className="required">*</span>
                                </label>
                                <input
                                    type="text"
                                    id="name"
                                    value={formData.name}
                                    readOnly
                                    aria-readonly="true"
                                />
                            </div>
                            <div className="form-group">
                                <label>School Type</label>
                                <select id="schoolType" value={formData.schoolType} onChange={handleInputChange}>
                                    <option value="primary">Primary School</option>
                                    <option value="secondary">Secondary School</option>
                                    <option value="combined">Combined School</option>
                                    <option value="college">College</option>
                                    <option value="university">University</option>
                                </select>
                            </div>
                        </div>
                        <div className="form-row">
                            <div className="form-group">
                                <label>Curriculum</label>
                                <select id="curriculum" value={formData.curriculum} onChange={handleInputChange}>
                                    <option value="cbc">CBC (Competency-Based Curriculum)</option>
                                    <option value="cbe">CBE (Competency-Based Education)</option>
                                    <option value="8-4-4">8-4-4 System</option>
                                    <option value="igcse">IGCSE</option>
                                    <option value="ib">International Baccalaureate</option>
                                </select>
                            </div>
                            <div className="form-group">
                                <label>Highest School Level</label>
                                <select
                                    id="highestLevel"
                                    value={formData.highestLevel}
                                    onChange={handleInputChange}
                                >
                                    {availableLevels.map((l) => (
                                        <option key={l.value} value={l.value}>
                                            {l.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>
                        <div className="form-group">
                            <label>School Motto</label>
                            <input
                                type="text"
                                id="motto"
                                value={formData.motto}
                                onChange={handleInputChange}
                                placeholder="Enter school motto"
                            />
                        </div>
                        <div className="form-group">
                            <label>About School</label>
                            <textarea
                                id="about"
                                rows="3"
                                value={formData.about}
                                onChange={handleInputChange}
                                placeholder="Describe your school…"
                            />
                        </div>

                        <div className="form-row">
                            <div className="form-group">
                                <label>Official School Stamp</label>
                                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                                    <div
                                        style={{
                                            width: 90,
                                            height: 90,
                                            border: '2px dashed var(--border)',
                                            borderRadius: 12,
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            overflow: 'hidden',
                                            background: 'var(--surface)',
                                            flexShrink: 0,
                                        }}
                                    >
                                        {schoolData?.stampUrl ? (
                                            <img
                                                src={schoolData.stampUrl}
                                                alt="Stamp"
                                                style={{
                                                    maxWidth: '100%',
                                                    maxHeight: '100%',
                                                    objectFit: 'contain',
                                                }}
                                            />
                                        ) : (
                                            <i
                                                className="fas fa-stamp"
                                                style={{ fontSize: 32, color: 'var(--surface-muted)' }}
                                            />
                                        )}
                                    </div>
                                    <div>
                                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                            <button
                                                type="button"
                                                className="btn btn-primary"
                                                onClick={() => handleStampUpload()}
                                                disabled={saving || !isOnline}
                                                style={{ padding: '8px 12px', fontSize: 13 }}
                                            >
                                                <i className="fas fa-upload"></i> Choose Image
                                            </button>
                                            <button
                                                type="button"
                                                className="btn btn-outline"
                                                onClick={() => handleStampUpload(stampCameraInputRef)}
                                                disabled={saving || !isOnline}
                                                style={{ padding: '8px 12px', fontSize: 13 }}
                                            >
                                                <i className="fas fa-camera"></i> Take Photo
                                            </button>
                                        </div>
                                        <p
                                            style={{
                                                fontSize: 11,
                                                color: 'var(--gray)',
                                                marginTop: 6,
                                                maxWidth: 240,
                                            }}
                                        >
                                            You&apos;ll be able to remove the background, crop, and zoom
                                            before saving.
                                        </p>
                                    </div>
                                </div>
                            </div>

                            <div className="form-group">
                                <label>Principal&apos;s Signature</label>
                                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                                    <div
                                        style={{
                                            width: 140,
                                            height: 90,
                                            border: '2px dashed var(--border)',
                                            borderRadius: 12,
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            overflow: 'hidden',
                                            background: 'var(--surface)',
                                            flexShrink: 0,
                                        }}
                                    >
                                        {schoolData?.principalSignatureUrl ? (
                                            <img
                                                src={schoolData.principalSignatureUrl}
                                                alt="Signature"
                                                style={{
                                                    maxWidth: '100%',
                                                    maxHeight: '100%',
                                                    objectFit: 'contain',
                                                }}
                                            />
                                        ) : (
                                            <i
                                                className="fas fa-signature"
                                                style={{ fontSize: 32, color: 'var(--surface-muted)' }}
                                            />
                                        )}
                                    </div>
                                    <div>
                                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                            <button
                                                type="button"
                                                className="btn btn-primary"
                                                onClick={() => handlePrincipalSignatureUpload()}
                                                disabled={saving || !isOnline}
                                                style={{ padding: '8px 12px', fontSize: 13 }}
                                            >
                                                <i className="fas fa-upload"></i> Choose Image
                                            </button>
                                            <button
                                                type="button"
                                                className="btn btn-outline"
                                                onClick={() =>
                                                    handlePrincipalSignatureUpload(
                                                        principalSignatureCameraInputRef
                                                    )
                                                }
                                                disabled={saving || !isOnline}
                                                style={{ padding: '8px 12px', fontSize: 13 }}
                                            >
                                                <i className="fas fa-camera"></i> Take Photo
                                            </button>
                                        </div>
                                        <p
                                            style={{
                                                fontSize: 11,
                                                color: 'var(--gray)',
                                                marginTop: 6,
                                                maxWidth: 240,
                                            }}
                                        >
                                            You&apos;ll be able to remove the background, crop, and zoom
                                            before saving.
                                        </p>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {activeTab === 'address' && (
                    <div className="form-section active">
                        <div className="form-row">
                            <div className="form-group">
                                <label>Country</label>
                                <input
                                    type="text"
                                    id="country"
                                    value={formData.country}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>City/Town</label>
                                <input
                                    type="text"
                                    id="city"
                                    value={formData.city}
                                    onChange={handleInputChange}
                                />
                            </div>
                        </div>
                        <div className="form-row">
                            <div className="form-group">
                                <label>State/Province</label>
                                <input
                                    type="text"
                                    id="state"
                                    value={formData.state}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Postal Code</label>
                                <input
                                    type="text"
                                    id="postalCode"
                                    value={formData.postalCode}
                                    onChange={handleInputChange}
                                />
                            </div>
                        </div>
                        <div className="form-group">
                            <label>Address</label>
                            <textarea
                                id="address"
                                rows="2"
                                value={formData.address}
                                onChange={handleInputChange}
                            />
                        </div>
                        <div className="form-row-3">
                            <div className="form-group">
                                <label>Phone Number</label>
                                <input
                                    type="tel"
                                    id="phone"
                                    value={formData.phone}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Email</label>
                                <input
                                    type="email"
                                    id="email"
                                    value={formData.email}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Website</label>
                                <input
                                    type="url"
                                    id="website"
                                    value={formData.website}
                                    onChange={handleInputChange}
                                    placeholder="https://example.com"
                                />
                            </div>
                        </div>
                    </div>
                )}

                {activeTab === 'class-teachers' && (
                    <div className="form-section active">
                        <h3 style={{ fontSize: 18, color: 'var(--secondary)', marginBottom: 20 }}>
                            Assign Class Teachers
                        </h3>
                        <p style={{ fontSize: 13, color: 'var(--gray)', marginBottom: 20 }}>
                            {useCustomClasses && customClasses.length > 0
                                ? 'Showing your customised classes. Assign a teacher to each.'
                                : 'Using default system classes. Enable customised classes in the Academic tab to override these.'}
                        </p>
                        <div className="table-container">
                            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                                <thead>
                                    <tr>
                                        <th
                                            style={{
                                                padding: '12px',
                                                textAlign: 'left',
                                                borderBottom: '2px solid var(--border)',
                                            }}
                                        >
                                            Class
                                        </th>
                                        <th
                                            style={{
                                                padding: '12px',
                                                textAlign: 'left',
                                                borderBottom: '2px solid var(--border)',
                                            }}
                                        >
                                            Level
                                        </th>
                                        <th
                                            style={{
                                                padding: '12px',
                                                textAlign: 'left',
                                                borderBottom: '2px solid var(--border)',
                                            }}
                                        >
                                            Assigned Teacher
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {resolveClassesForDisplay().map(
                                        ({ className, levelDisplay, isCustom }) => {
                                            const assignment = schoolData?.classTeachers?.[className];
                                            return (
                                                <tr
                                                    key={className}
                                                    style={{ borderBottom: '1px solid var(--border)' }}
                                                >
                                                    <td style={{ padding: '12px' }}>
                                                        {className}
                                                        {isCustom && (
                                                            <span
                                                                style={{
                                                                    marginLeft: 8,
                                                                    fontSize: 10,
                                                                    fontWeight: 600,
                                                                    padding: '2px 8px',
                                                                    borderRadius: 8,
                                                                    background: 'var(--surface-subtle)',
                                                                    color: 'var(--primary)',
                                                                }}
                                                            >
                                                                Custom
                                                            </span>
                                                        )}
                                                    </td>
                                                    <td
                                                        style={{
                                                            padding: '12px',
                                                            fontSize: 13,
                                                            color: 'var(--gray)',
                                                        }}
                                                    >
                                                        {levelDisplay}
                                                    </td>
                                                    <td style={{ padding: '12px' }}>
                                                        <select
                                                            onChange={async (e) => {
                                                                const newTeacherId = e.target.value;
                                                                const newClassTeachers = {
                                                                    ...(schoolData.classTeachers || {}),
                                                                    [className]: newTeacherId,
                                                                };
                                                                await updateDoc(
                                                                    doc(db, 'schools', schoolData.id),
                                                                    {
                                                                        classTeachers: newClassTeachers,
                                                                    }
                                                                );
                                                                setSchoolData((prev) => ({
                                                                    ...prev,
                                                                    classTeachers: newClassTeachers,
                                                                }));
                                                                showNotification(
                                                                    'Class teacher updated',
                                                                    'success'
                                                                );
                                                            }}
                                                            value={assignment || ''}
                                                        >
                                                            <option value="">Unassigned</option>
                                                            {teachers.map((t) => (
                                                                <option key={t.id} value={t.id}>
                                                                    {t.firstName} {t.lastName}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </td>
                                                </tr>
                                            );
                                        }
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {activeTab === 'academic' && (
                    <div className="form-section active">
                        <div className="form-row">
                            <div className="form-group">
                                <label>Academic Year Start</label>
                                <input
                                    type="date"
                                    id="academicStart"
                                    value={formData.academicStart}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Academic Year End</label>
                                <input
                                    type="date"
                                    id="academicEnd"
                                    value={formData.academicEnd}
                                    onChange={handleInputChange}
                                />
                            </div>
                        </div>
                        <div className="form-row-3">
                            <div className="form-group">
                                <label>Number of Terms</label>
                                <select
                                    id="numTerms"
                                    value={formData.numTerms}
                                    onChange={handleInputChange}
                                >
                                    <option value="2">2 Terms</option>
                                    <option value="3">3 Terms</option>
                                    <option value="4">4 Terms</option>
                                </select>
                            </div>
                            <div className="form-group">
                                <label>Current Term</label>
                                <select
                                    id="currentTerm"
                                    value={formData.currentTerm}
                                    onChange={handleInputChange}
                                >
                                    <option value="1">Term 1</option>
                                    <option value="2">Term 2</option>
                                    <option value="3">Term 3</option>
                                </select>
                            </div>
                            <div className="form-group">
                                <label>Grading System</label>
                                <select
                                    id="gradingSystem"
                                    value={formData.gradingSystem}
                                    onChange={handleInputChange}
                                >
                                    <option value="competency">Competency-Based</option>
                                    <option value="percentage">Percentage</option>
                                    <option value="letter">Letter Grade</option>
                                    <option value="gpa">GPA</option>
                                </select>
                            </div>
                        </div>
                        <div className="form-row-3">
                            <div className="form-group">
                                <label>Term Start</label>
                                <input
                                    type="date"
                                    id="termStart"
                                    value={formData.termStart}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Current Term End</label>
                                <input
                                    type="date"
                                    id="currentTermEnd"
                                    value={formData.currentTermEnd}
                                    onChange={handleInputChange}
                                />
                            </div>
                            <div className="form-group">
                                <label>Next Term Start</label>
                                <input
                                    type="date"
                                    id="nextTermStart"
                                    value={formData.nextTermStart}
                                    onChange={handleInputChange}
                                />
                            </div>
                        </div>
                        <div className="form-group">
                            <label>Core Subjects</label>
                            <input
                                type="text"
                                id="coreSubjects"
                                value={formData.coreSubjects}
                                onChange={handleInputChange}
                                placeholder="Separate with commas"
                            />
                        </div>
                        <div className="form-group">
                            <label>Optional Subjects</label>
                            <input
                                type="text"
                                id="optionalSubjects"
                                value={formData.optionalSubjects}
                                onChange={handleInputChange}
                                placeholder="Separate with commas"
                            />
                        </div>

                        <div
                            style={{
                                marginTop: '25px',
                                padding: '20px',
                                background: 'var(--surface)',
                                borderRadius: '12px',
                                border: '1px solid var(--border)',
                            }}
                        >
                            <h4
                                style={{
                                    marginBottom: '10px',
                                    color: 'var(--secondary)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '8px',
                                }}
                            >
                                <i className="fas fa-layer-group"></i> Class Structure & Customised Classes
                            </h4>
                            <p style={{ fontSize: '13px', color: 'var(--gray)', marginBottom: '15px' }}>
                                Toggle to use customised class names (e.g. Grade 3 Hope, Grade 3 East)
                                in place of default system classes across all pages.
                            </p>

                            <div className="form-group" style={{ marginBottom: '20px' }}>
                                <label
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '10px',
                                        cursor: 'pointer',
                                        fontWeight: '600',
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={useCustomClasses}
                                        onChange={(e) => setUseCustomClasses(e.target.checked)}
                                        style={{
                                            width: '18px',
                                            height: '18px',
                                            accentColor: 'var(--primary)',
                                        }}
                                    />
                                    Enable Customised Classes
                                </label>
                            </div>

                            {useCustomClasses && (
                                <div
                                    style={{
                                        borderTop: '1px solid var(--border)',
                                        paddingTop: '15px',
                                    }}
                                >
                                    <h5 style={{ marginBottom: '10px', color: 'var(--secondary)' }}>
                                        Add Custom Class
                                    </h5>
                                    <div className="form-row-3" style={{ marginBottom: '15px' }}>
                                        <div className="form-group">
                                            <label>Select Level</label>
                                            <select
                                                value={newClassLevel}
                                                onChange={(e) => {
                                                    const lvl = e.target.value;
                                                    setNewClassLevel(lvl);
                                                    const baseList = LEVEL_CLASSES[lvl] || [];
                                                    setNewClassBase(baseList[0] || '');
                                                }}
                                                style={{
                                                    padding: '8px 12px',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--border)',
                                                    background: 'white',
                                                }}
                                            >
                                                {availableLevels.map((l) => (
                                                    <option key={l.value} value={l.value}>
                                                        {l.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label>Base Class</label>
                                            <select
                                                value={newClassBase}
                                                onChange={(e) => setNewClassBase(e.target.value)}
                                                style={{
                                                    padding: '8px 12px',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--border)',
                                                    background: 'white',
                                                }}
                                            >
                                                {(LEVEL_CLASSES[newClassLevel] || []).map((cls) => (
                                                    <option key={cls} value={cls}>
                                                        {cls}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label>Additional Label (e.g. Hope, E)</label>
                                            <div style={{ display: 'flex', gap: '8px' }}>
                                                <input
                                                    type="text"
                                                    value={newClassLabel}
                                                    onChange={(e) => setNewClassLabel(e.target.value)}
                                                    placeholder="e.g. Hope"
                                                    style={{
                                                        padding: '8px 12px',
                                                        borderRadius: '8px',
                                                        border: '1px solid var(--border)',
                                                        flex: 1,
                                                    }}
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        if (!newClassBase) return;
                                                        const labelTrim = newClassLabel.trim();
                                                        const className = labelTrim
                                                            ? `${newClassBase} ${labelTrim}`
                                                            : newClassBase;
                                                        if (
                                                            customClasses.some(
                                                                (c) =>
                                                                    c.level === newClassLevel &&
                                                                    c.className === className
                                                            )
                                                        ) {
                                                            showNotification(
                                                                'Class already exists for this level',
                                                                'warning'
                                                            );
                                                            return;
                                                        }
                                                        const newEntry = {
                                                            id: Date.now().toString(),
                                                            level: newClassLevel,
                                                            baseClass: newClassBase,
                                                            label: labelTrim,
                                                            className,
                                                        };
                                                        setCustomClasses((prev) => [...prev, newEntry]);
                                                        setNewClassLabel('');
                                                        showNotification(
                                                            `Added class: ${className}`,
                                                            'success'
                                                        );
                                                    }}
                                                    className="btn btn-primary"
                                                    style={{ padding: '8px 16px', whiteSpace: 'nowrap' }}
                                                >
                                                    <i className="fas fa-plus"></i> Add
                                                </button>
                                            </div>
                                        </div>
                                    </div>

                                    {customClasses.length > 0 ? (
                                        <div style={{ marginTop: '15px' }}>
                                            <h6 style={{ marginBottom: '8px', color: 'var(--secondary)' }}>
                                                Configured Custom Classes:
                                            </h6>
                                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                                                {customClasses.map((cls) => (
                                                    <div
                                                        key={cls.id}
                                                        style={{
                                                            display: 'inline-flex',
                                                            alignItems: 'center',
                                                            gap: '8px',
                                                            background: 'white',
                                                            padding: '6px 12px',
                                                            borderRadius: '8px',
                                                            border: '1px solid var(--border)',
                                                            fontSize: '13px',
                                                        }}
                                                    >
                                                        <span
                                                            style={{
                                                                fontWeight: '600',
                                                                color: 'var(--primary)',
                                                            }}
                                                        >
                                                            {cls.className}
                                                        </span>
                                                        <span
                                                            style={{ fontSize: '11px', color: 'var(--gray)' }}
                                                        >
                                                            ({LEVEL_DISPLAY_NAMES[cls.level] || cls.level})
                                                        </span>
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                setCustomClasses((prev) =>
                                                                    prev.filter((c) => c.id !== cls.id)
                                                                )
                                                            }
                                                            style={{
                                                                border: 'none',
                                                                background: 'transparent',
                                                                color: 'var(--danger)',
                                                                cursor: 'pointer',
                                                                padding: '0 4px',
                                                            }}
                                                            title="Remove Class"
                                                        >
                                                            <i className="fas fa-times"></i>
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    ) : (
                                        <p
                                            style={{
                                                fontSize: '13px',
                                                color: 'var(--gray)',
                                                fontStyle: 'italic',
                                                margin: 0,
                                            }}
                                        >
                                            No custom classes added yet. Add classes above to override
                                            defaults.
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>

                        <div
                            style={{
                                marginTop: '25px',
                                padding: '20px',
                                background: 'var(--surface)',
                                borderRadius: '12px',
                                border: '1px solid var(--border)',
                            }}
                        >
                            <h4
                                style={{
                                    marginBottom: '10px',
                                    color: 'var(--secondary)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '8px',
                                }}
                            >
                                <i className="fas fa-book-open"></i> Subject Structure & Customised
                                Subjects
                            </h4>
                            <p style={{ fontSize: '13px', color: 'var(--gray)', marginBottom: '15px' }}>
                                Toggle to add customised or elective subjects per level in addition to
                                standard KICD subjects.
                            </p>

                            <div className="form-group" style={{ marginBottom: '20px' }}>
                                <label
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '10px',
                                        cursor: 'pointer',
                                        fontWeight: '600',
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={useCustomSubjects}
                                        onChange={(e) => setUseCustomSubjects(e.target.checked)}
                                        style={{
                                            width: '18px',
                                            height: '18px',
                                            accentColor: 'var(--primary)',
                                        }}
                                    />
                                    Enable Customised Subjects
                                </label>
                            </div>

                            {useCustomSubjects && (
                                <div
                                    style={{
                                        borderTop: '1px solid var(--border)',
                                        paddingTop: '15px',
                                    }}
                                >
                                    <h5 style={{ marginBottom: '10px', color: 'var(--secondary)' }}>
                                        Add Custom Subject
                                    </h5>
                                    <div className="form-row" style={{ marginBottom: '15px' }}>
                                        <div className="form-group">
                                            <label>Select Level</label>
                                            <select
                                                value={newSubjectLevel}
                                                onChange={(e) => setNewSubjectLevel(e.target.value)}
                                                style={{
                                                    padding: '8px 12px',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--border)',
                                                    background: 'white',
                                                }}
                                            >
                                                {availableLevels.map((l) => (
                                                    <option key={l.value} value={l.value}>
                                                        {l.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="form-group">
                                            <label>Subject Name</label>
                                            <div style={{ display: 'flex', gap: '8px' }}>
                                                <input
                                                    type="text"
                                                    value={newSubjectName}
                                                    onChange={(e) => setNewSubjectName(e.target.value)}
                                                    placeholder="e.g. Mandarin, Coding & Robotics"
                                                    style={{
                                                        padding: '8px 12px',
                                                        borderRadius: '8px',
                                                        border: '1px solid var(--border)',
                                                        flex: 1,
                                                    }}
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        const subName = newSubjectName.trim();
                                                        if (!subName) return;
                                                        if (
                                                            customSubjects.some(
                                                                (s) =>
                                                                    s.level === newSubjectLevel &&
                                                                    s.name.toLowerCase() ===
                                                                        subName.toLowerCase()
                                                            )
                                                        ) {
                                                            showNotification(
                                                                'Subject already exists for this level',
                                                                'warning'
                                                            );
                                                            return;
                                                        }
                                                        const newEntry = {
                                                            id: Date.now().toString(),
                                                            level: newSubjectLevel,
                                                            name: subName,
                                                        };
                                                        setCustomSubjects((prev) => [...prev, newEntry]);
                                                        setNewSubjectName('');
                                                        showNotification(
                                                            `Added custom subject: ${subName}`,
                                                            'success'
                                                        );
                                                    }}
                                                    className="btn btn-primary"
                                                    style={{ padding: '8px 16px', whiteSpace: 'nowrap' }}
                                                >
                                                    <i className="fas fa-plus"></i> Add
                                                </button>
                                            </div>
                                        </div>
                                    </div>

                                    {customSubjects.length > 0 ? (
                                        <div style={{ marginTop: '15px' }}>
                                            <h6 style={{ marginBottom: '8px', color: 'var(--secondary)' }}>
                                                Configured Custom Subjects:
                                            </h6>
                                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                                                {customSubjects.map((sub) => (
                                                    <div
                                                        key={sub.id}
                                                        style={{
                                                            display: 'inline-flex',
                                                            alignItems: 'center',
                                                            gap: '8px',
                                                            background: 'white',
                                                            padding: '6px 12px',
                                                            borderRadius: '8px',
                                                            border: '1px solid var(--border)',
                                                            fontSize: '13px',
                                                        }}
                                                    >
                                                        <span
                                                            style={{
                                                                fontWeight: '600',
                                                                color: 'var(--primary)',
                                                            }}
                                                        >
                                                            {sub.name}
                                                        </span>
                                                        <span
                                                            style={{ fontSize: '11px', color: 'var(--gray)' }}
                                                        >
                                                            ({LEVEL_DISPLAY_NAMES[sub.level] || sub.level})
                                                        </span>
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                setCustomSubjects((prev) =>
                                                                    prev.filter((s) => s.id !== sub.id)
                                                                )
                                                            }
                                                            style={{
                                                                border: 'none',
                                                                background: 'transparent',
                                                                color: 'var(--danger)',
                                                                cursor: 'pointer',
                                                                padding: '0 4px',
                                                            }}
                                                            title="Remove Subject"
                                                        >
                                                            <i className="fas fa-times"></i>
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    ) : (
                                        <p
                                            style={{
                                                fontSize: '13px',
                                                color: 'var(--gray)',
                                                fontStyle: 'italic',
                                                margin: 0,
                                            }}
                                        >
                                            No custom subjects added yet. Add subjects above.
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {activeTab === 'finance' && renderFinanceTab()}

                {activeTab === 'admins' && (
                    <div className="form-section active">
                        <div
                            style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                marginBottom: 20,
                                flexWrap: 'wrap',
                                gap: 10,
                            }}
                        >
                            <h3 style={{ fontSize: 16, color: 'var(--secondary)' }}>
                                School Administrators
                            </h3>
                            <button
                                className="btn btn-primary"
                                onClick={() => setShowAdminModal(true)}
                            >
                                <i className="fas fa-user-plus"></i> Add Admin
                            </button>
                        </div>
                        <div className="admin-list">{renderAdmins()}</div>
                    </div>
                )}

                {activeTab === 'settings' && (
                    <div className="form-section active">
                        <div className="form-group">
                            <label>Language</label>
                            <select id="language" value={formData.language} onChange={handleInputChange}>
                                <option value="en">English</option>
                                <option value="sw">Swahili</option>
                                <option value="fr">French</option>
                                <option value="es">Spanish</option>
                            </select>
                        </div>
                        <div className="form-group">
                            <label>Time Zone</label>
                            <select id="timezone" value={formData.timezone} onChange={handleInputChange}>
                                <option value="UTC+3">Africa/Nairobi (UTC+3)</option>
                                <option value="UTC+0">UTC+0</option>
                                <option value="UTC+1">UTC+1</option>
                                <option value="UTC+2">UTC+2</option>
                                <option value="UTC+4">UTC+4</option>
                            </select>
                        </div>
                        <div className="form-row">
                            <div className="form-group">
                                <label>Date Format</label>
                                <select
                                    id="dateFormat"
                                    value={formData.dateFormat}
                                    onChange={handleInputChange}
                                >
                                    <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                                    <option value="MM/DD/YYYY">MM/DD/YYYY</option>
                                    <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                                </select>
                            </div>
                            <div className="form-group">
                                <label>Time Format</label>
                                <select
                                    id="timeFormat"
                                    value={formData.timeFormat}
                                    onChange={handleInputChange}
                                >
                                    <option value="12h">12-hour (AM/PM)</option>
                                    <option value="24h">24-hour</option>
                                </select>
                            </div>
                        </div>
                        <div className="form-group">
                            <label style={checkRowStyle}>
                                <input
                                    type="checkbox"
                                    id="enableNotifications"
                                    checked={formData.enableNotifications}
                                    onChange={handleInputChange}
                                />
                                Enable Email Notifications
                            </label>
                        </div>
                        <div className="form-group">
                            <label style={checkRowStyle}>
                                <input
                                    type="checkbox"
                                    id="enableSMS"
                                    checked={formData.enableSMS}
                                    onChange={handleInputChange}
                                />
                                Enable SMS Notifications
                            </label>
                        </div>
                        <div className="form-group">
                            <label style={checkRowStyle}>
                                <input
                                    type="checkbox"
                                    id="enableBackup"
                                    checked={formData.enableBackup}
                                    onChange={handleInputChange}
                                />
                                Automatic Data Backup
                            </label>
                        </div>
                    </div>
                )}

                {activeTab !== 'finance' && (
                    <div
                        style={{
                            marginTop: 30,
                            paddingTop: 20,
                            borderTop: '1px solid var(--border)',
                            display: 'flex',
                            gap: 10,
                        }}
                    >
                        <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
                            {saving ? (
                                <>
                                    <span className="loading-spinner" style={spinnerStyle}></span>
                                    Saving…
                                </>
                            ) : (
                                <>
                                    <i className="fas fa-save"></i> Save Changes
                                </>
                            )}
                        </button>
                    </div>
                )}
            </div>

            <div className={`modal-overlay ${showAdminModal ? 'active' : ''}`}>
                <div className="modal">
                    <div className="modal-header">
                        <h2>Add Administrator</h2>
                        <button className="modal-close" onClick={() => setShowAdminModal(false)}>
                            <i className="fas fa-times"></i>
                        </button>
                    </div>
                    <form onSubmit={handleAddAdmin}>
                        <div className="form-row">
                            <div className="form-group">
                                <label>
                                    First Name <span className="required">*</span>
                                </label>
                                <input type="text" name="adminFirstName" required />
                            </div>
                            <div className="form-group">
                                <label>
                                    Last Name <span className="required">*</span>
                                </label>
                                <input type="text" name="adminLastName" required />
                            </div>
                        </div>
                        <div className="form-group">
                            <label>
                                Email <span className="required">*</span>
                            </label>
                            <input type="email" name="adminEmail" required />
                        </div>
                        <div className="form-group">
                            <label>
                                Role <span className="required">*</span>
                            </label>
                            <select name="adminRole" required>
                                <option value="admin" disabled={(roleCounts.admin || 0) >= 1}>
                                    Admin ({roleCounts.admin || 0}/1)
                                </option>
                                <option
                                    value="headteacher"
                                    disabled={(roleCounts.headteacher || 0) >= 1}
                                >
                                    HeadTeacher ({roleCounts.headteacher || 0}/1)
                                </option>
                                <option
                                    value="deputy-headteacher"
                                    disabled={(roleCounts['deputy-headteacher'] || 0) >= 2}
                                >
                                    Deputy-Headteacher ({roleCounts['deputy-headteacher'] || 0}/2)
                                </option>
                                <option value="accountant" disabled={(roleCounts.accountant || 0) >= 2}>
                                    Accountant ({roleCounts.accountant || 0}/2)
                                </option>
                            </select>
                        </div>
                        <div className="form-group">
                            <label>Phone Number</label>
                            <input type="tel" name="adminPhone" />
                        </div>
                        <div className="modal-footer">
                            <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => setShowAdminModal(false)}
                            >
                                Cancel
                            </button>
                            <button type="submit" className="btn btn-primary">
                                Add Admin
                            </button>
                        </div>
                    </form>
                </div>
            </div>
        </Layout>
    );
}

const disabledFieldStyle = {
    background: 'var(--surface-subtle)',
    color: 'var(--text-muted)',
    cursor: 'not-allowed',
    borderColor: 'var(--border)',
};

const spinnerStyle = {
    width: 20,
    height: 20,
    border: '2px solid color-mix(in srgb, var(--surface) 30%, transparent)',
    borderTopColor: 'white',
    borderRadius: '50%',
    animation: 'spin 1s linear infinite',
};

const checkRowStyle = {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    cursor: 'pointer',
};

const cachedBannerStyle = {
    background: 'var(--surface-subtle)',
    color: 'var(--brand-primary)',
    padding: '8px 16px',
    borderRadius: 8,
    marginBottom: 20,
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    fontSize: 13,
    border: '1px solid var(--border)',
};

const styles = `
    .profile-card { background:white; border-radius:16px; padding:30px; box-shadow:var(--shadow); margin-bottom:30px; max-width:1000px; margin:0 auto; }
    .profile-header { display:flex; align-items:center; gap:30px; margin-bottom:30px; padding:20px; background:var(--light); border-radius:12px; }
    .profile-avatar { width:120px; height:120px; border-radius:50%; background:var(--light); display:flex; align-items:center; justify-content:center; font-size:48px; color:var(--primary); border:3px solid var(--primary); position:relative; flex-shrink:0; overflow:hidden; }
    .profile-avatar img { width:100%; height:100%; border-radius:50%; object-fit:cover; }
    .profile-avatar .upload-btn { position:absolute; bottom:0; right:0; width:36px; height:36px; border-radius:50%; background:var(--primary); color:white; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:14px; transition:all 0.3s; }
    .profile-avatar .upload-btn:hover { background:var(--primary-dark); transform:scale(1.1); }
    .profile-info .school-id { font-size:14px; color:var(--gray); }
    .profile-info .school-status { display:inline-block; padding:4px 16px; border-radius:20px; font-size:13px; font-weight:600; margin-top:8px; }
    .profile-info .school-status.active { background:var(--surface-subtle); color:var(--success); }
    .profile-info .school-status.inactive { background:var(--surface-subtle); color:var(--danger); }
    .profile-info .school-status.pending { background:var(--surface-subtle); color:var(--warning); }
    .tabs { display:flex; gap:5px; border-bottom:2px solid var(--border); margin-bottom:25px; flex-wrap:wrap; }
    .tab { padding:12px 24px; border:none; background:transparent; color:var(--gray); font-weight:600; cursor:pointer; transition:all 0.3s; font-size:14px; border-bottom:3px solid transparent; margin-bottom:-2px; }
    .tab:hover { color:var(--secondary); }
    .tab.active { color:var(--primary); border-bottom-color:var(--primary); }
    .form-section { display:none; animation:fadeIn 0.3s ease; }
    .form-section.active { display:block; }
    .form-group { margin-bottom:20px; }
    .form-group label { display:block; font-size:14px; font-weight:600; color:var(--secondary); margin-bottom:5px; }
    .form-group label .required { color:var(--danger); }
    .form-group input, .form-group select, .form-group textarea { width:100%; padding:10px 15px; border:2px solid var(--border); border-radius:8px; font-size:14px; transition:all 0.3s; background:white; color:var(--secondary); }
    .form-group input:focus, .form-group select:focus, .form-group textarea:focus { outline:none; border-color:var(--primary); }
    .form-row { display:grid; grid-template-columns:1fr 1fr; gap:20px; }
    .form-row-3 { display:grid; grid-template-columns:1fr 1fr 1fr; gap:20px; }
    .admin-list { display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:20px; margin-top:20px; }
    .admin-card { background:var(--light); border-radius:12px; padding:20px; display:flex; align-items:center; gap:15px; transition:all 0.3s; }
    .admin-card:hover { box-shadow:var(--shadow); }
    .admin-card .admin-avatar { width:50px; height:50px; border-radius:50%; background:var(--primary); color:white; display:flex; align-items:center; justify-content:center; font-weight:600; font-size:20px; flex-shrink:0; }
    .admin-card .admin-info { flex:1; }
    .admin-card .admin-info .admin-name { font-weight:600; color:var(--secondary); }
    .admin-card .admin-info .admin-role { font-size:13px; color:var(--gray); }
    .admin-card .admin-info .admin-email { font-size:12px; color:var(--gray); }
    .admin-card .admin-actions { display:flex; gap:5px; }
    .admin-card .admin-actions button { padding:5px 10px; border:none; border-radius:6px; cursor:pointer; font-size:12px; transition:all 0.3s; }
    .admin-card .admin-actions .edit-admin { background:var(--primary); color:white; }
    .admin-card .admin-actions .remove-admin { background:var(--danger); color:white; }
    .modal-overlay { position:fixed; top:0; left:0; right:0; bottom:0; background:color-mix(in srgb, var(--text) 50%, transparent); z-index:1000; display:none; align-items:center; justify-content:center; padding:20px; backdrop-filter:blur(4px); }
    .modal-overlay.active { display:flex; }
    .modal { background:white; border-radius:16px; max-width:500px; width:100%; max-height:90vh; overflow-y:auto; padding:30px; animation:slideUp 0.3s ease; }
    .modal-header { display:flex; justify-content:space-between; align-items:center; margin-bottom:25px; }
    .modal-header h2 { font-size:22px; color:var(--secondary); }
    .modal-close { width:40px; height:40px; border:none; border-radius:50%; background:var(--light); cursor:pointer; font-size:18px; transition:all 0.3s; }
    .modal-close:hover { background:var(--border); }
    .modal-footer { display:flex; gap:10px; justify-content:flex-end; margin-top:25px; padding-top:20px; border-top:1px solid var(--border); }
    .custom-notification { position:fixed; top:20px; right:20px; padding:15px 20px; border-radius:8px; box-shadow:0 5px 15px color-mix(in srgb, var(--text) 20%, transparent); z-index:10000; display:flex; align-items:center; gap:10px; animation:slideIn 0.3s ease; max-width:400px; color:white; font-size:14px; }
    .finance-settings-header { margin-bottom:25px; }
    .finance-settings-header h3 { display:flex; align-items:center; gap:10px; }
    .fee-info-box { background:var(--surface-subtle); border-radius:12px; padding:20px; margin:20px 0; border-left:4px solid var(--primary); }
    .fee-info-box h4 { color:var(--primary); margin-bottom:10px; font-size:15px; }
    .fee-info-box ul { list-style:none; padding:0; margin:0; }
    .fee-info-box ul li { padding:6px 0; font-size:14px; color:var(--secondary); display:flex; align-items:center; gap:10px; }
    .fee-info-box ul li i { color:var(--success); width:20px; }
    @keyframes slideIn { from { transform:translateX(100%); opacity:0; } to { transform:translateX(0); opacity:1; } }
    @keyframes slideOut { from { transform:translateX(0); opacity:1; } to { transform:translateX(100%); opacity:0; } }
    @keyframes slideUp { from { transform:translateY(20px); opacity:0; } to { transform:translateY(0); opacity:1; } }
    @keyframes fadeIn { from { opacity:0; } to { opacity:1; } }
    @keyframes spin { to { transform:rotate(360deg); } }
    @media (max-width:768px) {
        .profile-card { padding:20px; }
        .profile-header { flex-direction:column; text-align:center; gap:15px; }
        .form-row, .form-row-3 { grid-template-columns:1fr; }
        .tabs { overflow-x:auto; flex-wrap:nowrap; }
        .tab { white-space:nowrap; padding:10px 16px; font-size:13px; }
        .admin-list { grid-template-columns:1fr; }
    }
    @media (max-width:480px) {
        .profile-avatar { width:100px; height:100px; font-size:36px; }
    }
`;
