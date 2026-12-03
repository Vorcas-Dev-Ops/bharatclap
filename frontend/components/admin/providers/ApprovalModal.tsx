"use client";

import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import Modal from '../common/Modal';
import Button from '../common/Button';
import Badge from '../common/Badge';
import { Provider, VerificationAction } from '../types';
import {
  ShieldCheck, Award, FileSearch, Mail, Phone, FileText,
  Download, ScanFace, History, CheckCircle2, Clock, XCircle
} from 'lucide-react';
import { BACKEND_URL, apiClient } from '@/config/api';
import RejectVerificationModal from './RejectVerificationModal';
import RequestDocsModal from './RequestDocsModal';

interface ApprovalModalProps {
  provider: Provider | null;
  onClose: () => void;
  onRefresh?: () => void;
}

// Resolve a stored doc reference into a loadable URL. Handles absolute URLs,
// data URIs and blob links; prefixes relative /uploads paths with the backend.
const resolveUrl = (url?: string | null): string | null => {
  if (!url) return null;
  if (url.startsWith('http') || url.startsWith('data:') || url.startsWith('blob:')) return url;
  return `${BACKEND_URL}${url}`;
};

const ACTION_META: Record<string, { label: string; color: string; icon: React.ReactNode }> = {
  approved: { label: 'Approved', color: 'text-green-600', icon: <CheckCircle2 size={14} className="text-green-600" /> },
  rejected: { label: 'Rejected', color: 'text-red-600', icon: <XCircle size={14} className="text-red-600" /> },
  requested_docs: { label: 'Docs Requested', color: 'text-amber-600', icon: <FileSearch size={14} className="text-amber-600" /> },
};

const ApprovalModal: React.FC<ApprovalModalProps> = ({ provider, onClose, onRefresh }) => {
  const [docPreviewUrl, setDocPreviewUrl] = useState<string | null>(null);
  const [docPreviewError, setDocPreviewError] = useState(false);
  const [docLabel, setDocLabel] = useState<string>('document');
  const [downloading, setDownloading] = useState(false);
  const [isRejectModalOpen, setIsRejectModalOpen] = useState(false);
  const [isRequestDocsModalOpen, setIsRequestDocsModalOpen] = useState(false);
  const [isApproving, setIsApproving] = useState(false);
  const [actions, setActions] = useState<VerificationAction[]>([]);
  const [loadingActions, setLoadingActions] = useState(false);
  // Approval gating: the reviewer must actually open the selfie + ID proof.
  const [viewedSelfie, setViewedSelfie] = useState(false);
  const [viewedIdProof, setViewedIdProof] = useState(false);

  const selfieSrc = resolveUrl(provider?.verification_docs?.selfie_url || provider?.user_id?.profile_image);
  const idProofSrc = resolveUrl(provider?.verification_docs?.id_proof_url || provider?.verification_docs?.aadhaar_front_url);
  const aadhaarBackSrc = resolveUrl(provider?.verification_docs?.aadhaar_back_url);

  useEffect(() => {
    // Reset review state whenever a different partner is opened.
    setViewedSelfie(false);
    setViewedIdProof(false);
    setDocPreviewUrl(null);
    setDocPreviewError(false);
    if (provider?._id) fetchActions(provider._id);
  }, [provider?._id]);

  const fetchActions = async (id: string) => {
    setLoadingActions(true);
    try {
      const res = await apiClient.get(`/providers/${id}/verification-actions`);
      setActions(res.data?.data || []);
    } catch (err) {
      console.error('Failed to load verification history:', err);
      setActions([]);
    } finally {
      setLoadingActions(false);
    }
  };

  if (!provider) return null;

  const handleApprove = async () => {
    setIsApproving(true);
    try {
      await apiClient.post(`/providers/${provider._id}/verification-action`, { action_type: 'approved' });
      if (onRefresh) onRefresh();
      onClose();
    } catch (err) {
      console.error('Approval failed:', err);
    } finally {
      setIsApproving(false);
    }
  };

  const statusVariant = provider.kyc_status === 'verified' ? 'success' : provider.kyc_status === 'pending' ? 'warning' : 'danger';

  const openDocument = (url: string | null, label = 'document') => {
    if (!url) return;
    if (label === 'selfie') setViewedSelfie(true);
    if (label === 'national_id' || label === 'aadhaar_front') setViewedIdProof(true);
    setDocPreviewUrl(url);
    setDocLabel(label);
    setDocPreviewError(false);
  };

  const handleDownload = async () => {
    if (!docPreviewUrl || downloading) return;
    setDownloading(true);
    try {
      const urlPath = docPreviewUrl.split('?')[0];
      const ext = urlPath.split('.').pop()?.toLowerCase() || 'pdf';
      const shortId = (provider._id || '').slice(-4).toUpperCase();
      const filename = `bharatclap_${shortId}_${docLabel}.${ext}`;

      const response = await fetch(docPreviewUrl);
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch (err) {
      console.error('Download failed:', err);
    } finally {
      setDownloading(false);
    }
  };

  // Approval gating: the reviewer must open every piece of evidence that
  // actually exists. If a document was never uploaded we do NOT hard-block the
  // approval (that is a data gap, not a reviewer action), but we surface a hint.
  const hasSelfie = Boolean(selfieSrc);
  const hasIdProof = Boolean(idProofSrc);
  const anyEvidence = hasSelfie || hasIdProof;
  const canApprove = !anyEvidence
    ? true
    : (!hasSelfie || viewedSelfie) && (!hasIdProof || viewedIdProof);
  const needsReviewHint = provider.kyc_status === 'pending' && anyEvidence && !canApprove;

  // Inline document preview overlay
  const previewModal = docPreviewUrl ? createPortal(
    <div className="fixed inset-0 z-[99999] flex flex-col">
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" onClick={() => setDocPreviewUrl(null)} />
      <div className="relative z-10 flex flex-col w-full h-full max-w-4xl mx-auto my-8 rounded-3xl overflow-hidden shadow-2xl">
        <div className="flex items-center justify-between px-6 py-4 bg-white border-b border-gray-100 flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-50 rounded-xl">
              <FileText size={18} className="text-blue-600" />
            </div>
            <div>
              <h3 className="text-sm font-black text-gray-900">Document Preview</h3>
              <p className="text-[10px] text-gray-400 font-medium uppercase tracking-widest">{docLabel.replace('_', ' ')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button"
              onClick={handleDownload}
              disabled={downloading}
              className="flex items-center gap-2 px-4 py-2 bg-green-50 text-green-700 rounded-xl text-xs font-bold hover:bg-green-100 transition-all disabled:opacity-50"
            >
              <Download size={14} />
              {downloading ? 'Downloading...' : 'Download'}
            </button>
            <button type="button" onClick={() => setDocPreviewUrl(null)} className="p-2 hover:bg-gray-100 rounded-xl transition-colors">
              <span className="text-gray-400 text-xl leading-none">&times;</span>
            </button>
          </div>
        </div>
        <div className="flex-1 bg-gray-100 flex items-center justify-center overflow-auto p-4">
          {docPreviewError ? (
            <div className="text-center p-8">
              <p className="text-gray-500 text-sm font-bold mb-4">Unable to display preview</p>
              <a href={docPreviewUrl} target="_blank" rel="noopener noreferrer"
                className="px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold hover:bg-blue-700 inline-block">
                Open in New Tab
              </a>
            </div>
          ) : (/\.(jpe?g|png|webp|gif|bmp|svg)(\?|$)/i.test(docPreviewUrl) || docPreviewUrl.startsWith('data:') || docPreviewUrl.includes('/image/')) ? (
            <img
              src={docPreviewUrl}
              alt="Document"
              className="max-w-full max-h-full object-contain rounded-lg shadow-lg"
              onError={() => setDocPreviewError(true)}
            />
          ) : (
            <iframe
              src={`https://docs.google.com/viewer?url=${encodeURIComponent(docPreviewUrl)}&embedded=true`}
              className="w-full h-full border-none"
              title="Document Preview"
            />
          )}
        </div>
      </div>
    </div>,
    document.body
  ) : null;

  const evidenceTile = (
    src: string | null,
    label: string,
    icon: React.ReactNode,
    viewed: boolean
  ) => (
    <div
      onClick={() => openDocument(src, label)}
      className={`bg-white/10 hover:bg-white/20 transition-all rounded-[1.5rem] p-4 border flex flex-col items-center gap-3 group/doc ${src ? 'cursor-pointer border-white/10' : 'cursor-not-allowed opacity-40 border-white/5'}`}
    >
      <div className="relative w-14 h-14 bg-white text-blue-600 rounded-2xl flex items-center justify-center shadow-md transition-transform group-hover/doc:-rotate-6">
        {icon}
        {src && viewed && (
          <div className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-green-500 rounded-full flex items-center justify-center border-2 border-blue-600">
            <CheckCircle2 size={12} className="text-white" />
          </div>
        )}
      </div>
      <p className="text-[9px] font-black uppercase tracking-widest text-blue-100">{label.replace('_', ' ')}</p>
      <p className="text-[8px] font-bold text-blue-200/70 -mt-1">{src ? (viewed ? 'Reviewed' : 'Tap to review') : 'Not provided'}</p>
    </div>
  );

  return (
    <>
      {previewModal}
      <Modal
        isOpen={!!provider}
        onClose={onClose}
        title="Partner Verification Review"
        size="md"
        footer={
          <div className="flex items-center justify-between w-full">
            <p className="text-[10px] text-gray-400 font-bold uppercase tracking-widest">
              {needsReviewHint
                ? 'Open the selfie & ID proof to enable approval'
                : anyEvidence
                  ? ''
                  : 'No KYC documents on file for this partner'}
            </p>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={onClose} className="text-[10px] uppercase font-black px-6">Close</Button>
              {provider.kyc_status === 'pending' && (
                <>
                  <Button variant="outline" size="sm" onClick={() => setIsRequestDocsModalOpen(true)} className="text-[10px] uppercase font-black text-amber-600 border-amber-100 bg-amber-50 shadow-sm">Request Docs</Button>
                  <Button variant="danger" size="sm" onClick={() => setIsRejectModalOpen(true)} className="text-[10px] uppercase font-black bg-red-600 shadow-lg">Reject</Button>
                  <Button variant="success" size="sm" onClick={handleApprove} disabled={!canApprove || isApproving} className="text-[10px] uppercase font-black bg-green-600 shadow-lg">
                    {isApproving ? 'Approving…' : 'Approve Access'}
                  </Button>
                </>
              )}
              {provider.kyc_status === 'rejected' && (
                <Button variant="outline" size="sm" onClick={() => setIsRequestDocsModalOpen(true)} className="text-[10px] uppercase font-black text-amber-600 border-amber-100 bg-amber-50 shadow-sm">Request Docs</Button>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-8 py-2">
          {/* Partner Identity Deck */}
          <div className="flex items-start gap-6 bg-gray-50/50 p-6 rounded-[2.5rem] border border-gray-100">
            <div className="relative group">
              <img
                src={selfieSrc || `https://ui-avatars.com/api/?name=${encodeURIComponent(provider.user_id?.name || 'Partner')}&background=EFF6FF&color=2563EB&bold=true&size=100`}
                alt={provider.user_id?.name || 'Partner'}
                className="w-24 h-24 rounded-[2rem] border-4 border-white shadow-md group-hover:rotate-3 transition-transform object-cover"
              />
              <div className={`absolute -bottom-1 -right-1 w-7 h-7 rounded-full border-4 border-white shadow-sm flex items-center justify-center ${provider.availability_status === 'available' ? 'bg-green-500' : 'bg-gray-300'}`}>
                <div className="w-1.5 h-1.5 bg-white rounded-full" />
              </div>
            </div>
            <div className="flex-1">
              <div className="flex justify-between items-start">
                <div>
                  <h3 className="text-xl font-black text-gray-900 tracking-tight">{provider.user_id?.name || 'Pending Identity'}</h3>
                  <p className="text-[10px] font-black text-blue-600 uppercase tracking-widest mt-1">Registry ID: {provider._id.slice(-6).toUpperCase()}</p>
                </div>
                <div className="scale-90 origin-left">
                  <Badge variant={statusVariant}>{provider.kyc_status}</Badge>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4 mt-6">
                <div className="flex items-center gap-2">
                  <div className="p-2 bg-white rounded-xl border border-gray-100 shadow-sm text-blue-500"><Mail size={12} /></div>
                  <span className="text-[11px] font-bold text-gray-600 truncate">{provider.user_id?.email || 'N/A'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="p-2 bg-white rounded-xl border border-gray-100 shadow-sm text-green-500"><Phone size={12} /></div>
                  <span className="text-[11px] font-bold text-gray-600">{provider.user_id?.phone || 'N/A'}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Rejection Intel (last rejection reason, if any) */}
          {provider.kyc_rejection_reason && (
            <div className="p-5 bg-amber-50 border border-amber-100 rounded-[2rem] flex items-start gap-4">
              <div className="p-2 bg-white rounded-xl text-amber-600 shadow-sm"><FileSearch size={16} /></div>
              <div>
                <p className="text-[8px] font-black uppercase tracking-widest text-amber-600 opacity-60 mb-1">Previous Rejection Reason</p>
                <p className="text-[11px] font-black text-gray-700">{provider.kyc_rejection_reason}</p>
              </div>
            </div>
          )}

          {/* Evidence Repository — selfie + Aadhaar front/back */}
          <div className="bg-blue-600 rounded-[2rem] p-6 text-white shadow-lg overflow-hidden relative group">
            <div className="absolute top-0 right-0 w-32 h-32 bg-white/10 rounded-full -translate-y-1/2 translate-x-1/2 group-hover:scale-110 transition-transform duration-700" />
            <div className="relative z-10">
              <div className="flex items-center justify-between mb-4">
                <h4 className="text-[10px] font-black uppercase tracking-[0.2em]">Evidence Repository</h4>
                <div className="flex items-center gap-1.5 px-2 py-0.5 bg-blue-500/50 rounded-lg border border-blue-400/30">
                  <div className="w-1.5 h-1.5 bg-blue-200 rounded-full animate-pulse" />
                  <span className="text-[8px] font-black uppercase tracking-widest">KYC Documents</span>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-4">
                {evidenceTile(selfieSrc, 'selfie', <ScanFace size={24} />, viewedSelfie)}
                {evidenceTile(idProofSrc, 'aadhaar_front', <ShieldCheck size={24} />, viewedIdProof)}
                {evidenceTile(aadhaarBackSrc, 'aadhaar_back', <Award size={24} />, false)}
              </div>
            </div>
          </div>

          {/* Verification Timeline */}
          <div className="rounded-[2rem] border border-gray-100 bg-gray-50/50 p-6">
            <div className="flex items-center gap-2 mb-4">
              <History size={16} className="text-blue-600" />
              <h4 className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-700">Decision Timeline</h4>
            </div>
            {loadingActions ? (
              <p className="text-[11px] font-bold text-gray-400">Loading history…</p>
            ) : actions.length === 0 ? (
              <p className="text-[11px] font-bold text-gray-400">No verification actions recorded yet.</p>
            ) : (
              <ul className="space-y-3">
                {actions.map(a => {
                  const meta = ACTION_META[a.action_type] || { label: a.action_type, color: 'text-gray-600', icon: <Clock size={14} className="text-gray-400" /> };
                  return (
                    <li key={a.id} className="flex items-start gap-3">
                      <div className="p-1.5 bg-white rounded-lg border border-gray-100 shadow-sm mt-0.5">{meta.icon}</div>
                      <div className="flex-1">
                        <p className={`text-[11px] font-black ${meta.color}`}>{meta.label}</p>
                        <p className="text-[10px] text-gray-500 font-medium">
                          {a.performed_by?.name ? `by ${a.performed_by.name}` : 'by system'}
                          {' · '}
                          {new Date(a.created_at).toLocaleString('en-IN')}
                        </p>
                        {a.details?.reasons && a.details.reasons.length > 0 && (
                          <p className="text-[10px] text-gray-500 mt-0.5">Reasons: {a.details.reasons.join(', ')}</p>
                        )}
                        {a.details?.custom_message && (
                          <p className="text-[10px] text-gray-500 mt-0.5 italic">&ldquo;{a.details.custom_message}&rdquo;</p>
                        )}
                        {a.details?.requested_docs && a.details.requested_docs.length > 0 && (
                          <p className="text-[10px] text-gray-500 mt-0.5">Requested: {a.details.requested_docs.join(', ')}</p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </Modal>

      <RejectVerificationModal
        isOpen={isRejectModalOpen}
        provider={provider}
        onClose={() => setIsRejectModalOpen(false)}
        onRejected={() => {
          if (onRefresh) onRefresh();
          onClose();
        }}
      />
      <RequestDocsModal
        isOpen={isRequestDocsModalOpen}
        provider={provider}
        onClose={() => setIsRequestDocsModalOpen(false)}
        onRequested={() => {
          if (onRefresh) onRefresh();
          setIsRequestDocsModalOpen(false);
          onClose();
        }}
      />
    </>
  );
};

export default ApprovalModal;
