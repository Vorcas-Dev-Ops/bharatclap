"use client";

import React, { useState, useEffect, useRef } from 'react';
import { Edit2, Save, X, Upload, Globe, Phone, Mail, Building2, ImageIcon, ShieldCheck, KeyRound, ShieldAlert, Copy, Check, ArrowRightLeft, UserCog, ExternalLink, AtSign } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { App, Input, Button, Modal } from 'antd';

import { API_URL, apiClient } from '@/config/api';
import { useSettings } from '@/context/SettingsContext';
import { useAuth } from '@/context/AuthContext';
import { setAuthState } from '@/utils/auth';
import { authHeaders, hasStoredSession } from "@/utils/sessionToken";

// Mirrors PASSWORD_REGEX in auth-service/src/middleware/validate.ts and the
// admin sign-in page, so the form rejects a weak password before the round-trip.
const PASSWORD_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#^()_\-+=])[A-Za-z\d@$!%*?&#^()_\-+=]{8,}$/;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const PASSWORD_HINT = 'Use 8+ characters with upper case, lower case, a number and a symbol.';

export default function SettingsContent() {
  const { message } = App.useApp();
  const { platformName: gName, supportEmail: gEmail, platformLogo: gLogo, supportPhone: gPhone, refreshSettings } = useSettings();
  const { user, refreshUser } = useAuth();

  const [isEditing, setIsEditing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const [platformName, setPlatformName] = useState(gName);
  const [supportEmail, setSupportEmail] = useState(gEmail);
  const [platformLogo, setPlatformLogo] = useState(gLogo);
  const [supportPhone, setSupportPhone] = useState(gPhone);
  const [logoPreview, setLogoPreview] = useState(gLogo);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // ─── 2FA State ───
  const [twoFactorStatus, setTwoFactorStatus] = useState<{
    twoFactorEnabled: boolean;
    hasPendingSetup?: boolean;
    recoveryCodesRemaining: number;
    isLocked?: boolean;
    adminRole?: string;
    canHandover?: boolean;
  } | null>(null);
  const [is2faModalOpen, setIs2faModalOpen] = useState(false);
  const [modalStep, setModalStep] = useState<'verify_current' | 'scan_new' | 'show_recovery'>('verify_current');
  const [current2faCode, setCurrent2faCode] = useState('');
  const [new2faCode, setNew2faCode] = useState('');
  const [newQrCode, setNewQrCode] = useState('');
  const [newSecret, setNewSecret] = useState('');
  const [setupTempToken, setSetupTempToken] = useState('');
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[]>([]);
  const [is2faLoading, setIs2faLoading] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);

  // ─── Account Handover State ───
  const [isHandoverModalOpen, setIsHandoverModalOpen] = useState(false);
  const [handoverStep, setHandoverStep] = useState<'verify' | 'share'>('verify');
  const [handoverCodeInput, setHandoverCodeInput] = useState('');
  const [handoverResult, setHandoverResult] = useState<{ handoverCode: string; expiresAt: string } | null>(null);
  const [handoverActive, setHandoverActive] = useState<{ handoverId: string; expiresAt: string; newEmail?: string | null; status?: string } | null>(null);
  const [isHandoverLoading, setIsHandoverLoading] = useState(false);
  const [copiedHandover, setCopiedHandover] = useState(false);

  // ─── Sign-in Credentials State ───
  const [isCredentialsModalOpen, setIsCredentialsModalOpen] = useState(false);
  const [credentialsCurrentPassword, setCredentialsCurrentPassword] = useState('');
  const [credentialsNewEmail, setCredentialsNewEmail] = useState('');
  const [credentialsNewPassword, setCredentialsNewPassword] = useState('');
  const [credentialsConfirmPassword, setCredentialsConfirmPassword] = useState('');
  const [isCredentialsLoading, setIsCredentialsLoading] = useState(false);

  const resetCredentialsForm = () => {
    setCredentialsCurrentPassword('');
    setCredentialsNewEmail('');
    setCredentialsNewPassword('');
    setCredentialsConfirmPassword('');
  };

  const handleOpenCredentialsModal = () => {
    resetCredentialsForm();
    setIsCredentialsModalOpen(true);
  };

  const handleUpdateCredentials = async () => {
    const nextEmail = credentialsNewEmail.trim().toLowerCase();
    const currentEmail = (user?.email || '').trim().toLowerCase();
    const wantsEmail = nextEmail.length > 0 && nextEmail !== currentEmail;
    const wantsPassword = credentialsNewPassword.length > 0;

    if (!credentialsCurrentPassword) {
      message.error('Enter the password you use today.');
      return;
    }
    if (!wantsEmail && !wantsPassword) {
      message.error('Enter a new email address, a new password, or both.');
      return;
    }
    if (wantsEmail && !EMAIL_PATTERN.test(nextEmail)) {
      message.error('Enter a valid email address.');
      return;
    }
    if (wantsPassword) {
      if (credentialsNewPassword !== credentialsConfirmPassword) {
        message.error('The new passwords do not match.');
        return;
      }
      if (!PASSWORD_PATTERN.test(credentialsNewPassword)) {
        message.error(PASSWORD_HINT);
        return;
      }
    }

    setIsCredentialsLoading(true);
    try {
      const res = await apiClient.post(`${API_URL}/users/admin/credentials`, {
        currentPassword: credentialsCurrentPassword,
        ...(wantsEmail ? { newEmail: nextEmail } : {}),
        ...(wantsPassword ? { newPassword: credentialsNewPassword } : {}),
      }, {
        headers: { ...authHeaders() }
      });

      // Every other device was signed out by the credential change, so the
      // response carries a replacement token for this one. Keep it, or the next
      // request from this tab would be rejected as a stale session.
      const nextToken = res.data?.token || res.data?.accessToken;
      if (nextToken) {
        setAuthState(nextToken, res.data?.role || 'admin');
      }
      if (refreshUser) await refreshUser();

      message.success(
        wantsEmail
          ? 'Credentials updated. Sign in with the new email address from now on.'
          : 'Password updated. All other devices have been signed out.'
      );
      setIsCredentialsModalOpen(false);
      resetCredentialsForm();
    } catch (err: unknown) {
      const apiMessage = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
      message.error(apiMessage || 'Could not update the credentials.');
    } finally {
      setIsCredentialsLoading(false);
    }
  };

  const fetch2FAStatus = async () => {
    try {
      if (!hasStoredSession()) return;
      const res = await apiClient.get(`${API_URL}/users/admin/2fa/status`, {
        headers: { ...authHeaders() }
      });
      setTwoFactorStatus(res.data);
    } catch (err) {
      console.error('Failed to fetch 2FA status:', err);
    }
  };

  const fetchHandoverStatus = async () => {
    try {
      if (!hasStoredSession()) return;
      const res = await apiClient.get(`${API_URL}/users/admin/handover/status`, {
        headers: { ...authHeaders() }
      });
      setHandoverActive(res.data?.active ? res.data : null);
    } catch (err) {
      console.error('Failed to fetch handover status:', err);
    }
  };

  useEffect(() => {
    fetch2FAStatus();
    fetchHandoverStatus();
  }, []);

  const handleOpenHandoverModal = () => {
    setHandoverCodeInput('');
    setHandoverResult(null);
    setCopiedHandover(false);
    setHandoverStep('verify');
    setIsHandoverModalOpen(true);
  };

  const handleInitiateHandover = async () => {
    if (!handoverCodeInput || handoverCodeInput.trim().length !== 6) {
      message.error('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setIsHandoverLoading(true);
    try {
      const res = await apiClient.post(`${API_URL}/users/admin/handover/initiate`, {
        code: handoverCodeInput.trim().replace(/\s+/g, '')
      }, {
        headers: { ...authHeaders() }
      });
      setHandoverResult({ handoverCode: res.data.handoverCode, expiresAt: res.data.expiresAt });
      setHandoverStep('share');
      fetchHandoverStatus();
    } catch (err: any) {
      const data = err.response?.data;
      const suffix = data?.attemptsRemaining !== undefined ? ` (${data.attemptsRemaining} attempts remaining)` : '';
      message.error((data?.message || 'Could not start the handover.') + suffix);
    } finally {
      setIsHandoverLoading(false);
    }
  };

  const handleCancelHandover = async () => {
    setIsHandoverLoading(true);
    try {
      await apiClient.post(`${API_URL}/users/admin/handover/cancel`, {}, {
        headers: { ...authHeaders() }
      });
      message.success('Handover cancelled.');
      setHandoverResult(null);
      setHandoverStep('verify');
      setIsHandoverModalOpen(false);
      fetchHandoverStatus();
    } catch (err: any) {
      message.error(err.response?.data?.message || 'Failed to cancel handover.');
    } finally {
      setIsHandoverLoading(false);
    }
  };

  const handleOpen2FAModal = async () => {
    setCurrent2faCode('');
    setNew2faCode('');
    setCopiedCodes(false);

    if (twoFactorStatus?.twoFactorEnabled) {
      setModalStep('verify_current');
      setIs2faModalOpen(true);
    } else {
      try {
        setIs2faLoading(true);
        const res = await apiClient.post(`${API_URL}/users/admin/2fa/initiate-setup`, {}, {
          headers: { ...authHeaders() }
        });
        setNewQrCode(res.data.qrCode);
        setNewSecret(res.data.secret);
        setSetupTempToken(res.data.tempToken);
        setModalStep('scan_new');
        setIs2faModalOpen(true);
      } catch (err: any) {
        message.error(err.response?.data?.message || 'Failed to initiate 2FA setup');
      } finally {
        setIs2faLoading(false);
      }
    }
  };

  const handleVerifyCurrentCode = async () => {
    if (!current2faCode || current2faCode.trim().length < 6) {
      message.error('Please enter a valid 6-digit 2FA code or recovery code');
      return;
    }
    setIs2faLoading(true);
    try {
      const res = await apiClient.post(`${API_URL}/users/admin/2fa/change`, {
        code: current2faCode.trim().replace(/\s+/g, '')
      }, {
        headers: { ...authHeaders() }
      });

      setNewQrCode(res.data.qrCode);
      setNewSecret(res.data.secret);
      setSetupTempToken(res.data.tempToken);
      setModalStep('scan_new');
      message.success('Current 2FA verified. Scan the new QR code to complete changing 2FA.');
    } catch (err: any) {
      message.error(err.response?.data?.message || 'Verification failed. Please check your code.');
    } finally {
      setIs2faLoading(false);
    }
  };

  const handleConfirmNew2FA = async () => {
    if (!new2faCode || new2faCode.trim().length !== 6) {
      message.error('Please enter the 6-digit code from your new authenticator app');
      return;
    }
    setIs2faLoading(true);
    try {
      const res = await apiClient.post(`${API_URL}/users/admin/2fa/verify-setup`, {
        tempToken: setupTempToken,
        code: new2faCode.trim().replace(/\s+/g, '')
      });

      if (res.data.recoveryCodes) {
        setNewRecoveryCodes(res.data.recoveryCodes);
        setModalStep('show_recovery');
      } else {
        message.success('2FA updated successfully!');
        setIs2faModalOpen(false);
        fetch2FAStatus();
      }
    } catch (err: any) {
      message.error(err.response?.data?.message || 'Invalid code from your new authenticator app. Please try again.');
    } finally {
      setIs2faLoading(false);
    }
  };

  const handleCloseRecovery = () => {
    setIs2faModalOpen(false);
    fetch2FAStatus();
    message.success('2FA configuration updated successfully!');
  };

  useEffect(() => {
    setPlatformName(gName);
    setSupportEmail(gEmail);
    setPlatformLogo(gLogo);
    setSupportPhone(gPhone);
    setLogoPreview(gLogo);
  }, [gName, gEmail, gLogo, gPhone]);

  const handleLogoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = reader.result as string;
      setPlatformLogo(base64);
      setLogoPreview(base64);
    };
    reader.readAsDataURL(file);
  };

  const handleCancel = () => {
    setPlatformName(gName);
    setSupportEmail(gEmail);
    setPlatformLogo(gLogo);
    setSupportPhone(gPhone);
    setLogoPreview(gLogo);
    setIsEditing(false);
  };

  const handleSave = async () => {
    setIsLoading(true);
    try {
      await apiClient.put(`${API_URL}/settings`, {
        platform_name: platformName,
        support_email: supportEmail,
        platform_logo: platformLogo,
        support_phone: supportPhone,
      }, {
        headers: { ...authHeaders() }
      });
      await refreshSettings();
      message.success('Platform settings updated successfully!');
      setIsEditing(false);
    } catch (error) {
      console.error('Failed to save settings:', error);
      message.error('Failed to update settings');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="w-full space-y-8 pb-16">
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-6 mb-10">
        <div>
          <h1 className="text-3xl font-black text-slate-900 tracking-tight">Platform Settings</h1>
          <p className="text-sm font-medium text-slate-500 mt-1">Manage your global platform identity and contact information.</p>
        </div>
        <AnimatePresence mode="wait">
          {!isEditing ? (
            <motion.button
              key="edit"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsEditing(true)}
              className="flex items-center gap-2 px-6 py-2.5 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50 text-slate-700 text-sm font-bold rounded-xl shadow-sm transition-all"
            >
              <Edit2 size={16} className="text-slate-500" /> Edit Settings
            </motion.button>
          ) : (
            <motion.button
              key="cancel"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={handleCancel}
              className="flex items-center gap-2 px-6 py-2.5 bg-white border border-slate-200 hover:bg-red-50 hover:text-red-600 hover:border-red-200 text-slate-700 text-sm font-bold rounded-xl transition-all shadow-sm"
            >
              <X size={16} /> Cancel Editing
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">

        {/* Logo Card */}
        <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden group flex flex-col items-center text-center">
          <div className="absolute top-0 right-0 w-28 h-28 bg-blue-50 rounded-bl-full -mr-6 -mt-6 transition-transform group-hover:scale-110 pointer-events-none"></div>
          <div className="w-12 h-12 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-600 mb-5 relative z-10">
            <ImageIcon size={24} />
          </div>
          <h2 className="text-base font-bold text-slate-800 mb-1 relative z-10">Platform Logo</h2>
          <p className="text-xs text-slate-500 mb-6 relative z-10">Shown in the sidebar & emails.</p>

          {/* Logo preview */}
          <div className="w-24 h-24 rounded-2xl border-2 border-dashed border-slate-200 flex items-center justify-center bg-slate-50 overflow-hidden mb-4 relative z-10">
            {logoPreview ? (
              <img src={logoPreview} alt="Platform Logo" className="w-full h-full object-contain" />
            ) : (
              <Globe size={32} className="text-slate-300" />
            )}
          </div>

          {isEditing ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleLogoChange}
              />
              <button type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-2 px-5 py-2 bg-blue-50 text-blue-600 text-xs font-bold rounded-xl hover:bg-blue-100 transition-colors relative z-10"
              >
                <Upload size={14} /> Upload Logo
              </button>
              {logoPreview && (
                <button type="button"
                  onClick={() => { setPlatformLogo(''); setLogoPreview(''); }}
                  className="mt-2 text-xs text-red-500 hover:text-red-700 font-bold relative z-10"
                >
                  Remove
                </button>
              )}
            </>
          ) : (
            <span className="text-xs text-slate-400 font-medium relative z-10">
              {logoPreview ? 'Logo uploaded' : 'No logo set'}
            </span>
          )}
        </div>

        {/* Platform Identity Card */}
        <div className="xl:col-span-2 bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden group">
          <div className="absolute top-0 right-0 w-28 h-28 bg-indigo-50 rounded-bl-full -mr-6 -mt-6 transition-transform group-hover:scale-110 pointer-events-none"></div>
          <div className="flex items-center gap-4 mb-8 relative z-10">
            <div className="w-12 h-12 rounded-xl bg-indigo-500/10 flex items-center justify-center text-indigo-600">
              <Building2 size={24} />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-800">Platform Identity</h2>
              <p className="text-xs font-medium text-slate-500">Core branding and contact details.</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-8 relative z-10">
            {/* Platform Name */}
            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Platform Name</label>
              {isEditing ? (
                <input
                  type="text"
                  value={platformName}
                  onChange={(e) => setPlatformName(e.target.value)}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold text-slate-900 focus:ring-2 focus:ring-indigo-500 outline-none transition-all"
                />
              ) : (
                <div className="flex items-center gap-2 border-b border-slate-100 pb-2">
                  <Globe size={16} className="text-slate-400 flex-shrink-0" />
                  <span className="text-2xl font-black text-slate-900">{platformName || '—'}</span>
                </div>
              )}
            </div>

            {/* Support Email */}
            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Support Email</label>
              {isEditing ? (
                <input
                  type="email"
                  value={supportEmail}
                  onChange={(e) => setSupportEmail(e.target.value)}
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold text-slate-900 focus:ring-2 focus:ring-indigo-500 outline-none transition-all"
                />
              ) : (
                <div className="flex items-center gap-2 border-b border-slate-100 pb-2">
                  <Mail size={16} className="text-slate-400 flex-shrink-0" />
                  <span className="text-base font-bold text-slate-900 truncate">{supportEmail || '—'}</span>
                </div>
              )}
            </div>

            {/* Support Phone */}
            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Support Phone</label>
              {isEditing ? (
                <input aria-label="+91 9876543210"
                  type="tel"
                  value={supportPhone}
                  onChange={(e) => setSupportPhone(e.target.value)}
                  placeholder="+91 9876543210"
                  className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold text-slate-900 focus:ring-2 focus:ring-indigo-500 outline-none transition-all"
                />
              ) : (
                <div className="flex items-center gap-2 border-b border-slate-100 pb-2">
                  <Phone size={16} className="text-slate-400 flex-shrink-0" />
                  <span className="text-base font-bold text-slate-900">{supportPhone || '—'}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Two-Factor Authentication Security Card */}
        <div className="xl:col-span-3 bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden group">
          <div className="absolute top-0 right-0 w-32 h-32 bg-emerald-50 rounded-bl-full -mr-6 -mt-6 transition-transform group-hover:scale-110 pointer-events-none"></div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 relative z-10">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-emerald-500/10 flex items-center justify-center text-emerald-600">
                <ShieldCheck size={24} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-slate-800">Two-Factor Authentication (2FA)</h2>
                <p className="text-xs font-medium text-slate-500">Protect your admin account with TOTP (Google Authenticator).</p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {twoFactorStatus?.twoFactorEnabled ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold rounded-full">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                  2FA Active
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-50 border border-amber-200 text-amber-700 text-xs font-bold rounded-full">
                  <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                  2FA Inactive
                </span>
              )}

              <button
                type="button"
                onClick={handleOpen2FAModal}
                className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition-all shadow-sm"
              >
                <KeyRound size={14} />
                {twoFactorStatus?.twoFactorEnabled ? 'Change 2FA Device' : 'Set Up 2FA'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-100 relative z-10 text-xs text-slate-600">
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Status</span>
              <span className={twoFactorStatus?.twoFactorEnabled ? "text-emerald-600 font-semibold" : "text-amber-600 font-semibold"}>
                {twoFactorStatus?.twoFactorEnabled ? "Enforced & Verified" : "Not yet configured"}
              </span>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Backup Recovery Codes</span>
              <span className="text-slate-800 font-semibold">
                {twoFactorStatus?.twoFactorEnabled ? `${twoFactorStatus.recoveryCodesRemaining} remaining` : "None"}
              </span>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Supported Apps</span>
              <span className="text-slate-500">Google Authenticator, Authy, 1Password</span>
            </div>
          </div>
        </div>

        {/* Sign-in Credentials Card */}
        <div className="xl:col-span-3 bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden group">
          <div className="absolute top-0 right-0 w-32 h-32 bg-sky-50 rounded-bl-full -mr-6 -mt-6 transition-transform group-hover:scale-110 pointer-events-none"></div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 relative z-10">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-sky-500/10 flex items-center justify-center text-sky-600">
                <AtSign size={24} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-slate-800">Sign-in Credentials</h2>
                <p className="text-xs font-medium text-slate-500 max-w-2xl">
                  Change the email address and password you use to reach the admin console. Both changes
                  require the password you use today.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleOpenCredentialsModal}
              className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition-all shadow-sm"
            >
              <KeyRound size={14} />
              Update Credentials
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-100 relative z-10 text-xs text-slate-600">
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Sign-in Email</span>
              <span className="text-slate-800 font-semibold break-all">{user?.email || '—'}</span>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Forgotten Password</span>
              <span className="text-slate-500">
                Use “Forgot password?” on the sign-in screen — a 6-digit code is emailed to this address.
              </span>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl">
              <span className="font-bold text-slate-700 block mb-1">Other Devices</span>
              <span className="text-slate-500">
                Any credential change signs out every other session. This device stays signed in.
              </span>
            </div>
          </div>
        </div>

        {/* Account Handover Security Card */}
        <div className="xl:col-span-3 bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden group">
          <div className="absolute top-0 right-0 w-32 h-32 bg-violet-50 rounded-bl-full -mr-6 -mt-6 transition-transform group-hover:scale-110 pointer-events-none"></div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 relative z-10">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-violet-500/10 flex items-center justify-center text-violet-600">
                <ArrowRightLeft size={24} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-slate-800">Account Handover</h2>
                <p className="text-xs font-medium text-slate-500 max-w-2xl">
                  Transfer this admin account to another person. You confirm with your current 6-digit code,
                  then the new owner sets their own password on their own device, scans a fresh QR code and
                  takes ownership. Your sessions are revoked the moment the handover completes.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {handoverActive ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-50 border border-amber-200 text-amber-700 text-xs font-bold rounded-full">
                  <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                  Handover pending
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-50 border border-slate-200 text-slate-600 text-xs font-bold rounded-full">
                  No handover in progress
                </span>
              )}

              <button
                type="button"
                onClick={handleOpenHandoverModal}
                disabled={!twoFactorStatus?.twoFactorEnabled}
                className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                title={twoFactorStatus?.twoFactorEnabled ? 'Start a handover' : 'Enable 2FA first'}
              >
                <UserCog size={14} />
                {handoverActive ? 'Manage Handover' : 'Hand Over Account'}
              </button>
            </div>
          </div>

          <div className="mt-4 pt-4 border-t border-slate-100 text-xs text-slate-500 relative z-10">
            {twoFactorStatus?.twoFactorEnabled
              ? 'Two-factor authentication is active, so handover is available.'
              : 'Two-factor authentication must be enabled first — the handover is authorised by your current 6-digit code.'}
            {handoverActive?.expiresAt && (
              <span className="block mt-1 text-amber-600 font-semibold">
                A handover started and expires at {new Date(handoverActive.expiresAt).toLocaleString()}.
              </span>
            )}
          </div>
        </div>

      </div>

      {/* 2FA Change / Setup Modal */}
      <Modal
        open={is2faModalOpen}
        onCancel={() => {
          if (!is2faLoading) setIs2faModalOpen(false);
        }}
        footer={null}
        centered
        width={480}
        destroyOnHidden
      >
        <div className="py-2">
          {modalStep === 'verify_current' && (
            <div className="space-y-4">
              <div className="text-center mb-6">
                <div className="w-12 h-12 bg-indigo-50 text-indigo-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <KeyRound size={24} />
                </div>
                <h3 className="text-lg font-bold text-slate-900">Change 2FA Authenticator</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Enter the 6-digit code from your current authenticator app (or a backup recovery code) to verify your identity.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">
                  Current 2FA Code / Recovery Code
                </label>
                <Input
                  size="large"
                  placeholder="e.g. 123456 or A1B2C3D4E5"
                  value={current2faCode}
                  onChange={(e) => setCurrent2faCode(e.target.value)}
                  className="rounded-xl text-center text-lg font-mono tracking-widest uppercase"
                  maxLength={10}
                  autoFocus
                  onPressEnter={handleVerifyCurrentCode}
                />
              </div>

              <div className="pt-2">
                <Button
                  type="primary"
                  size="large"
                  loading={is2faLoading}
                  onClick={handleVerifyCurrentCode}
                  className="w-full bg-indigo-600 hover:bg-indigo-500 font-bold rounded-xl h-11"
                >
                  Verify Current Code & Continue
                </Button>
              </div>
            </div>
          )}

          {modalStep === 'scan_new' && (
            <div className="space-y-4">
              <div className="text-center mb-4">
                <div className="w-12 h-12 bg-indigo-50 text-indigo-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <ShieldCheck size={24} />
                </div>
                <h3 className="text-lg font-bold text-slate-900">Link New Authenticator</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Scan this QR code in Google Authenticator or your authenticator app.
                </p>
              </div>

              {newQrCode && (
                <div className="flex justify-center p-3 bg-white rounded-2xl border border-slate-100 shadow-sm max-w-[200px] mx-auto">
                  <img src={newQrCode} alt="2FA QR Code" className="w-44 h-44 object-contain" />
                </div>
              )}

              {newSecret && (
                <div className="bg-slate-50 rounded-xl p-3 text-center">
                  <p className="text-[11px] text-slate-400 font-medium mb-1">Manual entry key:</p>
                  <code className="text-xs font-mono font-bold text-indigo-600 select-all tracking-wider">
                    {newSecret}
                  </code>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">
                  Enter 6-Digit Code from New App
                </label>
                <Input
                  size="large"
                  placeholder="000000"
                  value={new2faCode}
                  onChange={(e) => setNew2faCode(e.target.value)}
                  className="rounded-xl text-center text-xl font-mono tracking-[0.3em]"
                  maxLength={6}
                  onPressEnter={handleConfirmNew2FA}
                />
              </div>

              <div className="pt-2">
                <Button
                  type="primary"
                  size="large"
                  loading={is2faLoading}
                  onClick={handleConfirmNew2FA}
                  className="w-full bg-emerald-600 hover:bg-emerald-500 font-bold rounded-xl h-11"
                >
                  Confirm & Activate New 2FA
                </Button>
              </div>
            </div>
          )}

          {modalStep === 'show_recovery' && (
            <div className="space-y-4">
              <div className="text-center mb-4">
                <div className="w-12 h-12 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <ShieldAlert size={24} />
                </div>
                <h3 className="text-lg font-bold text-slate-900">Save New Recovery Codes</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Keep these backup codes in a safe place. If you ever lose your phone, you can use these to log in.
                  <strong className="text-amber-600 block mt-1">They will not be shown again.</strong>
                </p>
              </div>

              <div className="bg-slate-900 rounded-xl p-4">
                <div className="grid grid-cols-2 gap-2">
                  {newRecoveryCodes.map((code, idx) => (
                    <code key={idx} className="text-xs font-mono text-emerald-400 bg-slate-800 rounded px-2.5 py-1.5 text-center">
                      {code}
                    </code>
                  ))}
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <Button
                  size="large"
                  onClick={() => {
                    navigator.clipboard.writeText(newRecoveryCodes.join('\n'));
                    setCopiedCodes(true);
                    message.success('Recovery codes copied to clipboard');
                  }}
                  className="flex-1 font-bold rounded-xl h-11"
                  icon={copiedCodes ? <Check size={16} className="text-emerald-500" /> : <Copy size={16} />}
                >
                  {copiedCodes ? 'Copied!' : 'Copy Codes'}
                </Button>
                <Button
                  type="primary"
                  size="large"
                  onClick={handleCloseRecovery}
                  className="flex-1 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-xl h-11"
                >
                  Done
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Sign-in Credentials Modal */}
      <Modal
        open={isCredentialsModalOpen}
        onCancel={() => {
          if (!isCredentialsLoading) setIsCredentialsModalOpen(false);
        }}
        footer={null}
        centered
        width={480}
        destroyOnHidden
      >
        <div className="py-2 space-y-4">
          <div className="text-center mb-4">
            <div className="w-12 h-12 bg-sky-50 text-sky-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
              <AtSign size={24} />
            </div>
            <h3 className="text-lg font-bold text-slate-900">Update Sign-in Credentials</h3>
            <p className="text-xs text-slate-500 mt-1">
              Confirm the password you use today, then change the email address, the password, or both.
              Two-factor authentication is unchanged and still required at sign-in.
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Current Password</label>
            <Input.Password
              size="large"
              value={credentialsCurrentPassword}
              onChange={(e) => setCredentialsCurrentPassword(e.target.value)}
              placeholder="The password you use today"
              autoComplete="current-password"
              className="rounded-xl"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">
              New Email <span className="normal-case font-medium text-slate-400">(optional)</span>
            </label>
            <Input
              size="large"
              value={credentialsNewEmail}
              onChange={(e) => setCredentialsNewEmail(e.target.value)}
              placeholder={user?.email || 'you@bharatclap.in'}
              autoComplete="email"
              className="rounded-xl"
              onPressEnter={handleUpdateCredentials}
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">
              New Password <span className="normal-case font-medium text-slate-400">(optional)</span>
            </label>
            <Input.Password
              size="large"
              value={credentialsNewPassword}
              onChange={(e) => setCredentialsNewPassword(e.target.value)}
              placeholder="Choose a new password"
              autoComplete="new-password"
              className="rounded-xl"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Confirm New Password</label>
            <Input.Password
              size="large"
              value={credentialsConfirmPassword}
              onChange={(e) => setCredentialsConfirmPassword(e.target.value)}
              placeholder="Repeat the new password"
              autoComplete="new-password"
              className="rounded-xl"
              onPressEnter={handleUpdateCredentials}
            />
          </div>

          <p className="text-[11px] text-slate-500">{PASSWORD_HINT}</p>

          <div className="flex gap-2 pt-2">
            <Button
              size="large"
              onClick={() => setIsCredentialsModalOpen(false)}
              disabled={isCredentialsLoading}
              className="flex-1 font-bold rounded-xl h-11"
            >
              Cancel
            </Button>
            <Button
              type="primary"
              size="large"
              loading={isCredentialsLoading}
              onClick={handleUpdateCredentials}
              className="flex-1 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-xl h-11"
            >
              Save Changes
            </Button>
          </div>
        </div>
      </Modal>

      {/* Account Handover Modal */}
      <Modal
        open={isHandoverModalOpen}
        onCancel={() => {
          if (!isHandoverLoading) setIsHandoverModalOpen(false);
        }}
        footer={null}
        centered
        width={480}
        destroyOnHidden
      >
        <div className="py-2">
          {handoverStep === 'verify' && (
            <div className="space-y-4">
              <div className="text-center mb-4">
                <div className="w-12 h-12 bg-violet-50 text-violet-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <ArrowRightLeft size={24} />
                </div>
                <h3 className="text-lg font-bold text-slate-900">Hand Over This Account</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Enter the current 6-digit code from your authenticator app. This proves you are the
                  current owner and unlocks a one-time handover code.
                </p>
              </div>

              <Input
                size="large"
                placeholder="000000"
                value={handoverCodeInput}
                onChange={(e) => setHandoverCodeInput(e.target.value)}
                className="rounded-xl text-center text-xl font-mono tracking-[0.3em]"
                maxLength={6}
                autoFocus
                onPressEnter={handleInitiateHandover}
              />

              <div className="flex gap-2 pt-2">
                {handoverActive && (
                  <Button
                    size="large"
                    danger
                    loading={isHandoverLoading}
                    onClick={handleCancelHandover}
                    className="flex-1 font-bold rounded-xl h-11"
                  >
                    Cancel Active
                  </Button>
                )}
                <Button
                  type="primary"
                  size="large"
                  loading={isHandoverLoading}
                  onClick={handleInitiateHandover}
                  className="flex-1 bg-indigo-600 hover:bg-indigo-500 font-bold rounded-xl h-11"
                >
                  Verify & Generate Code
                </Button>
              </div>
            </div>
          )}

          {handoverStep === 'share' && handoverResult && (
            <div className="space-y-4">
              <div className="text-center mb-4">
                <div className="w-12 h-12 bg-emerald-50 text-emerald-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <ShieldCheck size={24} />
                </div>
                <h3 className="text-lg font-bold text-slate-900">Handover Code Ready</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Give this one-time code to the new owner. It works once and expires at{' '}
                  {new Date(handoverResult.expiresAt).toLocaleString()}.
                </p>
              </div>

              <div className="bg-slate-900 rounded-xl p-4">
                <code className="block text-[11px] font-mono text-emerald-400 break-all text-center select-all">
                  {handoverResult.handoverCode}
                </code>
              </div>

              <div className="flex gap-2">
                <Button
                  size="large"
                  onClick={() => {
                    navigator.clipboard.writeText(handoverResult.handoverCode);
                    setCopiedHandover(true);
                    message.success('Handover code copied');
                  }}
                  icon={copiedHandover ? <Check size={16} className="text-emerald-500" /> : <Copy size={16} />}
                  className="flex-1 font-bold rounded-xl h-11"
                >
                  {copiedHandover ? 'Copied!' : 'Copy Code'}
                </Button>
                <Button
                  size="large"
                  onClick={() => window.open('/admin/handover', '_blank')}
                  icon={<ExternalLink size={16} />}
                  className="flex-1 font-bold rounded-xl h-11"
                >
                  Open Page
                </Button>
              </div>

              <p className="text-[11px] text-amber-600 font-medium leading-relaxed">
                The new owner must open <span className="font-mono">/admin/handover</span> on their own device,
                enter this code, set a new password and scan a QR code. You will be signed out everywhere as
                soon as they confirm. Until then, keep this dialog or cancel the handover.
              </p>

              <div className="flex gap-2">
                <Button
                  size="large"
                  danger
                  loading={isHandoverLoading}
                  onClick={handleCancelHandover}
                  className="flex-1 font-bold rounded-xl h-11"
                >
                  Cancel Handover
                </Button>
                <Button
                  size="large"
                  onClick={() => setIsHandoverModalOpen(false)}
                  className="flex-1 font-bold rounded-xl h-11"
                >
                  Close
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Save Button */}
      <AnimatePresence>
        {isEditing && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            className="flex justify-end pt-4"
          >
            <button type="button"
              onClick={handleSave}
              disabled={isLoading}
              className="flex items-center gap-2 px-8 py-3.5 bg-indigo-600 text-white text-sm font-bold rounded-xl hover:bg-indigo-700 transition-colors shadow-lg shadow-indigo-600/30 disabled:opacity-60"
            >
              <Save size={18} /> {isLoading ? 'Saving...' : 'Save Settings'}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
