"use client";

import React, { useEffect, useRef, useState } from "react";
import { Button, Input, Form, App, ConfigProvider, theme } from "antd";
import type { InputRef } from "antd";
import {
    MailOutlined,
    LockOutlined,
    SafetyCertificateOutlined,
    ArrowLeftOutlined,
    CopyOutlined,
    CheckOutlined,
    KeyOutlined,
} from "@ant-design/icons";
import { motion, AnimatePresence } from "framer-motion";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { API_URL } from '@/config/api';
import { setAuthState } from '@/utils/auth';
import { useAuth } from '@/context/AuthContext';

type Stage = 'credentials' | 'setup_2fa' | 'verify_2fa' | 'recovery' | 'reset_request' | 'reset_confirm';

const PASSWORD_HINT = 'Use 8+ characters with upper case, lower case, a number and a symbol.';

// Mirrors PASSWORD_REGEX in auth-service/src/middleware/validate.ts. Checked here
// too so the form fails before a round-trip, not after.
const PASSWORD_RULE = {
    pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#^()_\-+=])[A-Za-z\d@$!%*?&#^()_\-+=]{8,}$/,
    message: PASSWORD_HINT,
};

// Same rules as PASSWORD_RULE, split up so the reset screen can show which one is
// still missing while the password is being typed.
const PASSWORD_CHECKS: { label: string; test: (value: string) => boolean }[] = [
    { label: '8 characters or more', test: (v) => v.length >= 8 },
    { label: 'An upper case letter', test: (v) => /[A-Z]/.test(v) },
    { label: 'A lower case letter', test: (v) => /[a-z]/.test(v) },
    { label: 'A number', test: (v) => /\d/.test(v) },
    { label: 'A symbol', test: (v) => /[@$!%*?&#^()_\-+=]/.test(v) },
];

// Last used administrator address, so a reset round-trip or a reload does not
// force it to be retyped.
const REMEMBERED_EMAIL_KEY = 'admin_login_email';

// Only internal admin paths are accepted from ?next=, otherwise the parameter
// would work as an open redirect.
const safeNextPath = (raw: string | null): string => {
    if (!raw) return '/admin/dashboard';
    let target = raw;
    try {
        target = decodeURIComponent(raw);
    } catch {
        return '/admin/dashboard';
    }
    if (!target.startsWith('/admin/') || target.startsWith('/admin/login')) {
        return '/admin/dashboard';
    }
    return target;
};

const PasswordRequirements = ({ value }: { value: string }) => (
    <ul className="-mt-2 mb-5 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
        {PASSWORD_CHECKS.map(({ label, test }) => {
            const met = test(value);
            return (
                <li
                    key={label}
                    className={`flex items-center gap-1.5 text-[11px] leading-4 transition-colors ${
                        met ? 'text-emerald-400' : 'text-slate-500'
                    }`}
                >
                    <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                        {met
                            ? <CheckOutlined className="text-[10px]" />
                            : <span className="h-1 w-1 rounded-full bg-slate-600" />}
                    </span>
                    {label}
                </li>
            );
        })}
    </ul>
);

// Inline styles here rather than Tailwind utilities: antd sets font-size/text-align
// on `.ant-input` itself, so the 6-digit code styling has to win deterministically.
const CODE_INPUT_STYLE: React.CSSProperties = {
    fontSize: 20,
    letterSpacing: '0.4em',
    paddingLeft: '0.4em',
    textAlign: 'center',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
};

const RECOVERY_INPUT_STYLE: React.CSSProperties = {
    textAlign: 'center',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    letterSpacing: '0.18em',
    paddingLeft: '0.18em',
    textTransform: 'uppercase',
};

const AdminLoginPage = () => {
    const router = useRouter();
    const { loginSuccess } = useAuth();
    const { message } = App.useApp();
    const [loading, setLoading] = useState(false);
    const [stage, setStage] = useState<Stage>('credentials');
    const [tempToken, setTempToken] = useState('');
    const [qrCode, setQrCode] = useState('');
    const [totpSecret, setTotpSecret] = useState('');
    const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
    const [showRecoveryCodes, setShowRecoveryCodes] = useState(false);
    const [secretCopied, setSecretCopied] = useState(false);
    // Password reset: the address the code was sent to, and the address left in
    // the sign-in form so it does not have to be typed twice.
    const [resetEmail, setResetEmail] = useState('');
    const [credentialsEmail, setCredentialsEmail] = useState('');
    // Read straight off the control rather than an antd form store: a value placed
    // there by browser autofill never reaches the store, and this is exactly the
    // case that made "Back to sign in" lose the address.
    const credentialsEmailRef = useRef<InputRef>(null);
    const resetEmailRef = useRef<InputRef>(null);
    // Mirrors the new-password field so the requirement list can update per keystroke.
    const [passwordDraft, setPasswordDraft] = useState('');

    const rememberEmail = (email: string) => {
        const next = (email || '').trim();
        if (!next) return;
        setCredentialsEmail(next);
        try {
            sessionStorage.setItem(REMEMBERED_EMAIL_KEY, next);
        } catch {
            // Storage disabled — the in-memory value still carries the address.
        }
    };

    // Restore the address from an earlier stage or an earlier page load.
    useEffect(() => {
        try {
            const saved = sessionStorage.getItem(REMEMBERED_EMAIL_KEY);
            if (saved) setCredentialsEmail(saved);
        } catch {
            // Storage unavailable; start blank.
        }
    }, []);

    // "Forgot password?" — carry whatever is in the email field right now, even if
    // it arrived through browser autofill and never reached component state.
    const handleOpenResetRequest = () => {
        const typed = (credentialsEmailRef.current?.input?.value || '').trim();
        if (typed) rememberEmail(typed);
        setStage('reset_request');
    };

    // Every "Back to sign in" link — keeps the address entered on the reset screen.
    const handleBackToSignIn = () => {
        const typedOnReset = (resetEmailRef.current?.input?.value || '').trim();
        const next = typedOnReset || resetEmail || credentialsEmail;
        if (next) rememberEmail(next);
        setPasswordDraft('');
        setStage('credentials');
    };

    // Copy the manual 2FA setup key, so it never has to be transcribed by hand.
    const handleCopySecret = async () => {
        if (!totpSecret) return;
        try {
            await navigator.clipboard.writeText(totpSecret);
            setSecretCopied(true);
            message.success('Setup key copied');
            setTimeout(() => setSecretCopied(false), 2000);
        } catch {
            message.error('Could not copy — select the key to copy it manually');
        }
    };

    // Step 1: Email + Password → get tempToken
    const handleCredentials = async (values: { email: string; password: string }) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/login`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify(values),
            });
            const data = await res.json();

            if (!res.ok) {
                message.error(data.message || 'Login failed');
                return;
            }

            if (data.token || data.accessToken) {
                completeLogin(data);
                return;
            }

            setTempToken(data.tempToken);

            if (data.requiresTwoFactorSetup) {
                await handleSetup2FA(data.tempToken);
            } else if (data.requiresTwoFactor) {
                setStage('verify_2fa');
            }
        } catch (error: any) {
            message.error(error?.message === 'Failed to fetch'
                ? 'Cannot connect to server.'
                : 'Login failed. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    // Step 2a: Fetch QR code for first-time setup
    const handleSetup2FA = async (token: string) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/2fa/setup`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({ tempToken: token }),
            });
            const data = await res.json();

            if (!res.ok) {
                message.error(data.message || 'Failed to set up 2FA');
                return;
            }

            setQrCode(data.qrCode);
            setTotpSecret(data.secret);
            setStage('setup_2fa');
        } catch {
            message.error('Failed to set up 2FA');
        } finally {
            setLoading(false);
        }
    };

    // Step 2b: Verify first TOTP code during setup
    const handleVerifySetup = async (values: { code: string }) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/2fa/verify-setup`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({ tempToken, code: values.code?.trim().replace(/\s+/g, '') }),
            });
            const data = await res.json();

            if (!res.ok) {
                message.error(data.message || 'Invalid code');
                return;
            }

            // Show recovery codes before completing login
            if (data.recoveryCodes) {
                setRecoveryCodes(data.recoveryCodes);
                setShowRecoveryCodes(true);
                // Store data for after user acknowledges recovery codes
                sessionStorage.setItem('_admin_login_data', JSON.stringify(data));
            } else {
                completeLogin(data);
            }
        } catch {
            message.error('Verification failed');
        } finally {
            setLoading(false);
        }
    };

    // Step 3: Verify TOTP on regular login
    const handleVerify2FA = async (values: { code: string }) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/2fa/verify`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({ tempToken, code: values.code?.trim().replace(/\s+/g, '') }),
            });
            const data = await res.json();

            if (!res.ok) {
                const msg = data.attemptsRemaining !== undefined
                    ? `Invalid code. ${data.attemptsRemaining} attempts remaining.`
                    : data.message || 'Invalid code';
                message.error(msg);
                return;
            }

            completeLogin(data);
        } catch {
            message.error('Verification failed');
        } finally {
            setLoading(false);
        }
    };

    // Recovery code login
    const handleRecovery = async (values: { recoveryCode: string }) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/2fa/recover`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({ tempToken, recoveryCode: values.recoveryCode?.trim().toUpperCase() }),
            });
            const data = await res.json();

            if (!res.ok) {
                message.error(data.message || 'Invalid recovery code');
                return;
            }

            completeLogin(data);
        } catch {
            message.error('Recovery failed');
        } finally {
            setLoading(false);
        }
    };

    // Step 1a: Request an emailed reset code. The response is deliberately
    // identical whether or not the address exists, so the UI must not imply that
    // delivery proves the account is real either.
    const handleResetRequest = async (values: { email: string }) => {
        const email = (values.email || '').trim().toLowerCase();
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/password-reset/request`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({ email }),
            });
            const data = await res.json().catch(() => ({}));

            if (!res.ok) {
                message.error(data.message || 'Could not send the reset code. Please try again.');
                return;
            }

            setResetEmail(email);
            rememberEmail(email);
            setPasswordDraft('');
            message.success(data.message || 'If that email belongs to an active administrator, a 6-digit code has been sent.');
            setStage('reset_confirm');
        } catch {
            message.error('Cannot connect to server.');
        } finally {
            setLoading(false);
        }
    };

    // Step 1b: Exchange the emailed code for a new password. This does NOT sign
    // the administrator in — the new password plus an authenticator code are
    // still required on the normal sign-in screen.
    const handleResetConfirm = async (values: { code: string; newPassword: string }) => {
        try {
            setLoading(true);
            const res = await fetch(`${API_URL}/users/admin/password-reset/confirm`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                },
                credentials: 'include',
                body: JSON.stringify({
                    email: resetEmail,
                    otp: (values.code || '').trim(),
                    newPassword: values.newPassword,
                }),
            });
            const data = await res.json().catch(() => ({}));

            if (!res.ok) {
                message.error(data.message || 'Invalid or expired code.');
                return;
            }

            message.success(data.message || 'Password updated. Sign in with your new password and 2FA.');
            rememberEmail(resetEmail);
            setPasswordDraft('');
            setStage('credentials');
        } catch {
            message.error('Cannot connect to server.');
        } finally {
            setLoading(false);
        }
    };

    const completeLogin = (data: any) => {
        const token = data.token || data.accessToken || data.user?.token || data.user?.accessToken;
        const role = data.role || data.user?.role || 'admin';
        setAuthState(token, role);
        loginSuccess(token, { ...data, token, role });
        message.success('Login successful!');
        // Return the administrator to the page they asked for. middleware.ts emits
        // ?redirect=, the client-side guard emits ?next=; both name an admin path.
        const params = new URLSearchParams(window.location.search);
        router.replace(safeNextPath(params.get('redirect') || params.get('next')));
    };

    const handleAcknowledgeRecoveryCodes = () => {
        setShowRecoveryCodes(false);
        const stored = sessionStorage.getItem('_admin_login_data');
        if (stored) {
            sessionStorage.removeItem('_admin_login_data');
            completeLogin(JSON.parse(stored));
        }
    };

    // ─── Recovery Codes Modal ───
    if (showRecoveryCodes) {
        return (
            <div className="admin-dark-auth min-h-screen bg-slate-950 flex items-center justify-center px-4 py-10">
                <motion.div
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="w-full max-w-[460px] rounded-3xl border border-slate-800/80 bg-slate-900/90 p-8 shadow-2xl shadow-slate-950/60 sm:p-10"
                >
                    <header className="text-center">
                        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-500/10 ring-1 ring-amber-500/20">
                            <SafetyCertificateOutlined className="text-[26px] text-amber-400" />
                        </div>
                        <h2 className="text-[22px] font-semibold leading-7 tracking-tight text-white">
                            Save your recovery codes
                        </h2>
                        <p className="mx-auto mt-2 max-w-[38ch] text-[13px] leading-5 text-slate-400">
                            Use these to sign in if you lose your authenticator.
                            <span className="font-semibold text-amber-400"> They are shown only once.</span>
                        </p>
                    </header>

                    <div className="mt-6 rounded-2xl border border-slate-800 bg-slate-950/40 p-4">
                        <div className="grid grid-cols-2 gap-2.5">
                            {recoveryCodes.map((code, i) => (
                                <code
                                    key={i}
                                    className="rounded-lg bg-slate-900 px-3 py-2.5 text-center font-mono text-[13px] tracking-wider text-emerald-400"
                                >
                                    {code}
                                </code>
                            ))}
                        </div>
                    </div>

                    <div className="mt-6 space-y-3">
                        <Button
                            onClick={() => {
                                navigator.clipboard.writeText(recoveryCodes.join('\n'));
                                message.success('Copied to clipboard!');
                            }}
                            className="w-full rounded-xl font-semibold"
                        >
                            Copy all codes
                        </Button>

                        <Button
                            type="primary"
                            onClick={handleAcknowledgeRecoveryCodes}
                            className="w-full rounded-xl font-semibold"
                        >
                            I&apos;ve saved these codes — continue
                        </Button>
                    </div>

                    <p className="mt-5 text-center text-[11px] leading-4 text-slate-600">
                        Store them in a password manager — not in email or chat.
                    </p>
                </motion.div>
            </div>
        );
    }

    return (
        <div className="admin-dark-auth min-h-screen bg-slate-950 flex items-center justify-center px-4 py-10 relative overflow-hidden">
            {/* Background effects */}
            <div className="pointer-events-none absolute inset-0">
                <div className="absolute left-1/2 top-0 h-[620px] w-[620px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-indigo-900/20 blur-3xl" />
                <div className="absolute -bottom-32 -right-24 h-[420px] w-[420px] rounded-full bg-indigo-800/10 blur-3xl" />
            </div>

            <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.5 }}
                className="relative z-10 w-full max-w-[460px]"
            >
                <div className="rounded-3xl border border-slate-800/80 bg-slate-900/70 p-8 shadow-2xl shadow-slate-950/60 backdrop-blur-xl sm:p-10">
                    {/* Header */}
                    <header className="text-center">
                        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-500/10 ring-1 ring-indigo-500/20">
                            <SafetyCertificateOutlined className="text-[26px] text-indigo-400" />
                        </div>
                        <h1 className="text-[26px] font-semibold leading-8 tracking-tight text-white">
                            Admin Portal
                        </h1>
                        <p className="mx-auto mt-2 max-w-[36ch] text-[13px] leading-5 text-slate-400">
                            {stage === 'credentials' && 'Sign in with your administrator credentials to continue'}
                            {stage === 'setup_2fa' && 'Scan the code below, then confirm the 6-digit code to finish setup'}
                            {stage === 'verify_2fa' && 'Enter the 6-digit code shown in your authenticator app'}
                            {stage === 'recovery' && 'Enter one of the recovery codes you saved during 2FA setup'}
                            {stage === 'reset_request' && 'Enter the email address for your administrator account'}
                            {stage === 'reset_confirm' && 'Enter the code from the email, then choose a new password'}
                        </p>
                    </header>

                    <div className="mt-8">
                        <AnimatePresence mode="wait">
                            {/* ─── Stage: Credentials ─── */}
                            {stage === 'credentials' && (
                                <motion.div key="credentials" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <Form
                                        onFinish={handleCredentials}
                                        layout="vertical"
                                        requiredMark={false}
                                        // Admin credentials are deliberately not autofilled. The
                                        // browser offers entries saved for the customer and
                                        // provider logins on this same origin, and its autofill
                                        // preview paints a white box over the dark field.
                                        autoComplete="off"
                                        // Seeded after a successful reset so the address does not
                                        // have to be typed again on the sign-in screen.
                                        initialValues={{ email: credentialsEmail }}
                                        onValuesChange={(changed) => {
                                            if (typeof changed.email === 'string') rememberEmail(changed.email);
                                        }}
                                    >
                                        <Form.Item
                                            name="email"
                                            label="Admin email"
                                            rules={[{ required: true, message: 'Email is required' }]}
                                        >
                                            <Input
                                                ref={credentialsEmailRef}
                                                prefix={<MailOutlined className="mr-2 text-slate-500" />}
                                                placeholder="you@bharatclap.in"
                                                autoComplete="off"
                                                inputMode="email"
                                            />
                                        </Form.Item>
                                        <Form.Item
                                            name="password"
                                            label="Password"
                                            rules={[{ required: true, message: 'Password is required' }]}
                                        >
                                            <Input.Password
                                                prefix={<LockOutlined className="mr-2 text-slate-500" />}
                                                placeholder="Enter your password"
                                                autoComplete="off"
                                            />
                                        </Form.Item>
                                        <div className="-mt-2 mb-5 flex justify-end">
                                            <button
                                                type="button"
                                                onClick={handleOpenResetRequest}
                                                className="text-[12px] font-medium text-indigo-400 transition-colors hover:text-indigo-300"
                                            >
                                                Forgot password?
                                            </button>
                                        </div>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Continue
                                        </Button>
                                    </Form>

                                    <div className="mt-7 border-t border-slate-800/80 pt-5 text-center">
                                        <Link href="/login" className="text-[13px] text-slate-500 transition-colors hover:text-slate-300">
                                            Not an administrator? Go to customer login
                                        </Link>
                                    </div>
                                </motion.div>
                            )}

                            {/* ─── Stage: 2FA Setup ─── */}
                            {stage === 'setup_2fa' && (
                                <motion.div key="setup" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <div className="rounded-2xl border border-slate-800/80 bg-slate-950/40 p-5 text-center">
                                        <p className="text-[12px] leading-5 text-slate-400">
                                            Scan with Google Authenticator, Authy or 1Password.
                                        </p>

                                        {qrCode && (
                                            <div className="mx-auto mt-4 w-fit rounded-2xl bg-white p-3 shadow-lg shadow-slate-950/50">
                                                <img
                                                    src={qrCode}
                                                    alt="Two-factor authentication QR code"
                                                    className="h-40 w-40"
                                                />
                                            </div>
                                        )}

                                        <div className="mt-5 border-t border-slate-800/80 pt-4">
                                            <p className="text-[10px] font-semibold uppercase leading-4 tracking-[0.12em] text-slate-500">
                                                Can&apos;t scan? Enter this key manually
                                            </p>
                                            <div className="mt-2.5 flex items-stretch gap-2">
                                                <code className="min-w-0 flex-1 break-all rounded-lg bg-slate-800/70 px-3 py-2 text-left font-mono text-[12px] leading-5 tracking-wide text-indigo-300 select-all">
                                                    {totpSecret}
                                                </code>
                                                <button
                                                    type="button"
                                                    onClick={handleCopySecret}
                                                    aria-label="Copy setup key"
                                                    className="flex w-10 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800/70 text-slate-400 transition-colors hover:border-slate-600 hover:text-slate-200"
                                                >
                                                    {secretCopied ? <CheckOutlined /> : <CopyOutlined />}
                                                </button>
                                            </div>
                                        </div>
                                    </div>

                                    <Form onFinish={handleVerifySetup} layout="vertical" requiredMark={false} className="mt-6">
                                        <Form.Item
                                            name="code"
                                            label="Verification code"
                                            rules={[{ required: true, message: 'Enter the 6-digit code' }]}
                                        >
                                            <Input
                                                placeholder="6-digit code"
                                                maxLength={6}
                                                inputMode="numeric"
                                                autoComplete="one-time-code"
                                                // The inline tracking is inherited by ::placeholder, so it
                                                // has to be reset there or the hint reads "6 - d i g i t".
                                                className="placeholder:font-sans placeholder:text-sm placeholder:tracking-normal"
                                                style={CODE_INPUT_STYLE}
                                            />
                                        </Form.Item>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Verify &amp; enable 2FA
                                        </Button>
                                    </Form>

                                    <div className="mt-4 text-center">
                                        <Button
                                            type="link"
                                            onClick={() => {
                                                handleBackToSignIn();
                                                setQrCode('');
                                                setTotpSecret('');
                                            }}
                                            icon={<ArrowLeftOutlined />}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Back to sign in
                                        </Button>
                                    </div>
                                </motion.div>
                            )}

                            {/* ─── Stage: 2FA Verify ─── */}
                            {stage === 'verify_2fa' && (
                                <motion.div key="verify" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <Form onFinish={handleVerify2FA} layout="vertical" requiredMark={false}>
                                        <Form.Item
                                            name="code"
                                            label="Authenticator code"
                                            rules={[{ required: true, message: 'Enter the 6-digit code' }]}
                                        >
                                            <Input
                                                placeholder="6-digit code"
                                                maxLength={6}
                                                inputMode="numeric"
                                                autoComplete="one-time-code"
                                                autoFocus
                                                className="placeholder:font-sans placeholder:text-sm placeholder:tracking-normal"
                                                style={CODE_INPUT_STYLE}
                                            />
                                        </Form.Item>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Verify &amp; sign in
                                        </Button>
                                    </Form>

                                    <div className="mt-5 border-t border-slate-800/80 pt-4 text-center">
                                        <Button
                                            type="link"
                                            onClick={() => setStage('recovery')}
                                            icon={<KeyOutlined />}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Lost your authenticator? Use a recovery code
                                        </Button>
                                    </div>
                                </motion.div>
                            )}

                            {/* ─── Stage: Recovery ─── */}
                            {stage === 'recovery' && (
                                <motion.div key="recovery" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <Form onFinish={handleRecovery} layout="vertical" requiredMark={false}>
                                        <Form.Item
                                            name="recoveryCode"
                                            label="Recovery code"
                                            rules={[{ required: true, message: 'Enter a recovery code' }]}
                                        >
                                            <Input
                                                placeholder="e.g. A1B2C3D4E5"
                                                autoComplete="off"
                                                className="placeholder:tracking-normal"
                                                style={RECOVERY_INPUT_STYLE}
                                            />
                                        </Form.Item>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Recover access
                                        </Button>
                                    </Form>

                                    <div className="mt-5 border-t border-slate-800/80 pt-4 text-center">
                                        <Button
                                            type="link"
                                            onClick={() => setStage('verify_2fa')}
                                            icon={<ArrowLeftOutlined />}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Back to authenticator code
                                        </Button>
                                    </div>
                                </motion.div>
                            )}
                            {/* ─── Stage: Reset request ─── */}
                            {stage === 'reset_request' && (
                                <motion.div key="reset_request" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <Form
                                        onFinish={handleResetRequest}
                                        layout="vertical"
                                        requiredMark={false}
                                        autoComplete="off"
                                        initialValues={{ email: credentialsEmail }}
                                        onValuesChange={(changed) => {
                                            // Keep the sign-in form in step, so abandoning the reset
                                            // does not cost the user another round of typing.
                                            if (typeof changed.email === 'string') rememberEmail(changed.email);
                                        }}
                                    >
                                        <Form.Item
                                            name="email"
                                            label="Admin email"
                                            rules={[
                                                { required: true, message: 'Email is required' },
                                                { type: 'email', message: 'Enter a valid email address' },
                                            ]}
                                        >
                                            <Input
                                                ref={resetEmailRef}
                                                prefix={<MailOutlined className="mr-2 text-slate-500" />}
                                                placeholder="you@bharatclap.in"
                                                autoComplete="off"
                                                inputMode="email"
                                                autoFocus
                                            />
                                        </Form.Item>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Send reset code
                                        </Button>
                                    </Form>

                                    <p className="mt-4 text-center text-[11px] leading-4 text-slate-500">
                                        If the address is registered, a 6-digit code valid for 10 minutes is on its way.
                                    </p>

                                    <div className="mt-5 border-t border-slate-800/80 pt-4 text-center">
                                        <Button
                                            type="link"
                                            onClick={handleBackToSignIn}
                                            icon={<ArrowLeftOutlined />}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Back to sign in
                                        </Button>
                                    </div>
                                </motion.div>
                            )}

                            {/* ─── Stage: Reset confirm ─── */}
                            {stage === 'reset_confirm' && (
                                <motion.div key="reset_confirm" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                                    <div className="mb-6 rounded-xl border border-slate-800/80 bg-slate-950/40 px-4 py-3">
                                        <p className="text-[10px] font-semibold uppercase leading-4 tracking-[0.12em] text-slate-500">
                                            Code sent to
                                        </p>
                                        <p className="mt-1 truncate font-mono text-[13px] text-slate-300">{resetEmail}</p>
                                    </div>

                                    <Form
                                        onFinish={handleResetConfirm}
                                        layout="vertical"
                                        requiredMark={false}
                                        onValuesChange={(changed) => {
                                            if (typeof changed.newPassword === 'string') setPasswordDraft(changed.newPassword);
                                        }}
                                    >
                                        <Form.Item
                                            name="code"
                                            label="Reset code"
                                            rules={[
                                                { required: true, message: 'Enter the 6-digit code' },
                                                { pattern: /^\d{6}$/, message: 'Enter the 6-digit code from the email' },
                                            ]}
                                        >
                                            <Input
                                                placeholder="6-digit code"
                                                maxLength={6}
                                                inputMode="numeric"
                                                autoComplete="one-time-code"
                                                autoFocus
                                                className="placeholder:font-sans placeholder:text-sm placeholder:tracking-normal"
                                                style={CODE_INPUT_STYLE}
                                            />
                                        </Form.Item>
                                        <Form.Item
                                            name="newPassword"
                                            label="New password"
                                            rules={[{ required: true, message: 'Choose a new password' }, PASSWORD_RULE]}
                                        >
                                            <Input.Password
                                                prefix={<LockOutlined className="mr-2 text-slate-500" />}
                                                placeholder="New password"
                                                autoComplete="new-password"
                                            />
                                        </Form.Item>
                                        <PasswordRequirements value={passwordDraft} />
                                        <Form.Item
                                            name="confirmPassword"
                                            label="Confirm new password"
                                            dependencies={['newPassword']}
                                            rules={[
                                                { required: true, message: 'Re-enter the new password' },
                                                ({ getFieldValue }) => ({
                                                    validator(_, value) {
                                                        if (!value || getFieldValue('newPassword') === value) {
                                                            return Promise.resolve();
                                                        }
                                                        return Promise.reject(new Error('Passwords do not match'));
                                                    },
                                                }),
                                            ]}
                                        >
                                            <Input.Password
                                                prefix={<LockOutlined className="mr-2 text-slate-500" />}
                                                placeholder="Repeat new password"
                                                autoComplete="new-password"
                                            />
                                        </Form.Item>
                                        <Button
                                            type="primary"
                                            htmlType="submit"
                                            loading={loading}
                                            className="w-full rounded-xl font-semibold"
                                        >
                                            Update password
                                        </Button>
                                    </Form>

                                    <div className="mt-5 flex flex-wrap items-center justify-center gap-x-2 border-t border-slate-800/80 pt-4">
                                        <Button
                                            type="link"
                                            onClick={() => handleResetRequest({ email: resetEmail })}
                                            disabled={loading}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Resend code
                                        </Button>
                                        <span className="text-slate-700">·</span>
                                        <Button
                                            type="link"
                                            onClick={handleBackToSignIn}
                                            icon={<ArrowLeftOutlined />}
                                            className="text-xs text-slate-500 hover:text-indigo-400"
                                        >
                                            Back to sign in
                                        </Button>
                                    </div>
                                </motion.div>
                            )}
                        </AnimatePresence>
                    </div>
                </div>

                <p className="mt-6 text-center text-[11px] leading-4 text-slate-600">
                    Protected area — activity is logged and monitored.
                </p>
            </motion.div>
        </div>
    );
};

export default function AdminLoginPageWrapper() {
    return (
        <ConfigProvider
            theme={{
                // Dark algorithm so antd's own tokens (labels, borders, placeholder,
                // error text, message toasts) are legible on the slate card. Without
                // it the light defaults paint near-black labels and white inputs.
                algorithm: theme.darkAlgorithm,
                token: {
                    colorPrimary: '#6366f1',
                    colorInfo: '#6366f1',
                    borderRadius: 12,
                    controlHeight: 48,
                    fontSize: 14,
                    fontFamily: 'inherit',
                    colorBgContainer: '#1e293b',
                    colorBorder: '#1e293b',
                    colorText: '#e2e8f0',
                    colorTextPlaceholder: '#64748b',
                },
                components: {
                    // Label colour + the gaps between a label, its input and the next
                    // field are the bulk of the "text spacing" in this form.
                    Form: {
                        labelColor: '#cbd5e1',
                        labelFontSize: 13,
                        labelHeight: 20,
                        verticalLabelPadding: '0 0 6px',
                        verticalLabelMargin: 0,
                        itemMarginBottom: 20,
                    },
                    Input: {
                        paddingInline: 14,
                        inputFontSize: 14,
                        hoverBorderColor: '#334155',
                        activeBorderColor: '#6366f1',
                        activeShadow: '0 0 0 3px rgba(99, 102, 241, 0.18)',
                        hoverBg: '#243044',
                        activeBg: '#243044',
                    },
                },
            }}
        >
            <App>
                <AdminLoginPage />
            </App>
        </ConfigProvider>
    );
}
