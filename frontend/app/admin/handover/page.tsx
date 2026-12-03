"use client";

import React, { useState } from "react";
import { Button, Input, Form, App, ConfigProvider } from "antd";
import { KeyOutlined, MailOutlined, LockOutlined, UserOutlined, SafetyCertificateOutlined, ArrowLeftOutlined, CheckCircleOutlined } from "@ant-design/icons";
import { motion, AnimatePresence } from "framer-motion";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { API_URL } from '@/config/api';
import { setAuthState } from '@/utils/auth';
import { useAuth } from '@/context/AuthContext';

/**
 * Admin ownership handover — completed by the INCOMING admin.
 *
 * The outgoing admin starts the handover from Settings and shares a one-time
 * code. This page redeems that code: the new owner sets their own credentials,
 * scans a fresh authenticator QR code and confirms it. The backend then rotates
 * the credential in place and revokes every session of the previous owner.
 */

type Stage = 'redeem' | 'scan' | 'done';

type RedeemValues = {
  handoverCode: string;
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
};

const PASSWORD_HINT = 'At least 8 characters with an uppercase letter, lowercase letter, number and special character.';

const HandoverPage = () => {
  const router = useRouter();
  const { loginSuccess } = useAuth();
  const { message } = App.useApp();

  const [stage, setStage] = useState<Stage>('redeem');
  const [loading, setLoading] = useState(false);
  const [handoverCode, setHandoverCode] = useState('');
  const [qrCode, setQrCode] = useState('');
  const [totpSecret, setTotpSecret] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [session, setSession] = useState<any>(null);

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${API_URL}/users/admin/handover/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      credentials: 'include',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };

  // Step 2: redeem the code, set the new identity and get the QR code
  const handleRedeem = async (values: RedeemValues) => {
    if (values.password !== values.confirmPassword) {
      message.error('Passwords do not match.');
      return;
    }
    try {
      setLoading(true);
      const { ok, data } = await post('accept', {
        handoverCode: values.handoverCode.trim().toLowerCase(),
        name: values.name.trim(),
        email: values.email.trim(),
        password: values.password,
      });
      if (!ok) {
        message.error(data.message || 'Could not redeem this handover code.');
        return;
      }
      setHandoverCode(values.handoverCode.trim().toLowerCase());
      setQrCode(data.qrCode);
      setTotpSecret(data.secret);
      setStage('scan');
    } catch {
      message.error('Cannot connect to server.');
    } finally {
      setLoading(false);
    }
  };

  // Step 3: confirm the new authenticator and take ownership
  const handleConfirm = async (values: { code: string }) => {
    try {
      setLoading(true);
      const { ok, data } = await post('confirm', {
        handoverCode,
        code: values.code?.trim().replace(/\s+/g, ''),
      });
      if (!ok) {
        message.error(data.message || 'Invalid code. Please try again.');
        return;
      }
      setSession(data);
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setStage('done');
    } catch {
      message.error('Cannot connect to server.');
    } finally {
      setLoading(false);
    }
  };

  const enterDashboard = () => {
    if (!session) {
      router.replace('/admin/login');
      return;
    }
    const token = session.token || session.accessToken || session.user?.token;
    const role = session.role || session.user?.role || 'admin';
    if (token) {
      setAuthState(token, role);
      loginSuccess(token, { ...session, token, role });
    }
    router.replace('/admin/dashboard');
  };

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center px-4 relative overflow-hidden">
      <div className="absolute top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[600px] h-[600px] bg-indigo-900/20 rounded-full blur-3xl" />
      <div className="absolute bottom-0 right-0 translate-x-1/2 translate-y-1/2 w-[400px] h-[400px] bg-slate-800/30 rounded-full blur-3xl" />

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="w-full max-w-md relative z-10"
      >
        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 rounded-2xl p-8 shadow-2xl shadow-slate-950/50">
          <div className="text-center mb-8">
            <div className="w-14 h-14 bg-indigo-600/10 rounded-2xl flex items-center justify-center mx-auto mb-4">
              <SafetyCertificateOutlined className="text-2xl text-indigo-400" />
            </div>
            <h1 className="text-2xl font-bold text-white tracking-tight">Account Handover</h1>
            <p className="text-sm text-slate-500 mt-1">
              {stage === 'redeem' && 'Enter the handover code you received'}
              {stage === 'scan' && 'Link your authenticator app'}
              {stage === 'done' && 'You now own this account'}
            </p>
          </div>

          <AnimatePresence mode="wait">
            {stage === 'redeem' && (
              <motion.div key="redeem" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                <Form onFinish={handleRedeem} layout="vertical" requiredMark={false}>
                  <Form.Item
                    name="handoverCode"
                    rules={[{ required: true, message: 'Handover code is required' }]}
                  >
                    <Input
                      prefix={<KeyOutlined className="text-slate-500 mr-2" />}
                      placeholder="Handover code"
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white placeholder:text-slate-500 font-mono text-sm"
                    />
                  </Form.Item>
                  <Form.Item name="name" rules={[{ required: true, message: 'Full name is required' }]}>
                    <Input
                      prefix={<UserOutlined className="text-slate-500 mr-2" />}
                      placeholder="Your full name"
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white placeholder:text-slate-500"
                    />
                  </Form.Item>
                  <Form.Item
                    name="email"
                    rules={[{ required: true, type: 'email', message: 'A valid email is required' }]}
                  >
                    <Input
                      prefix={<MailOutlined className="text-slate-500 mr-2" />}
                      placeholder="Your admin email"
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white placeholder:text-slate-500"
                    />
                  </Form.Item>
                  <Form.Item
                    name="password"
                    rules={[{ required: true, message: 'Password is required' }, { min: 8, message: PASSWORD_HINT }]}
                  >
                    <Input.Password
                      prefix={<LockOutlined className="text-slate-500 mr-2" />}
                      placeholder="New password"
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white placeholder:text-slate-500"
                    />
                  </Form.Item>
                  <Form.Item
                    name="confirmPassword"
                    dependencies={['password']}
                    rules={[{ required: true, message: 'Confirm your password' }]}
                  >
                    <Input.Password
                      prefix={<LockOutlined className="text-slate-500 mr-2" />}
                      placeholder="Confirm password"
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white placeholder:text-slate-500"
                    />
                  </Form.Item>
                  <p className="text-[11px] text-slate-500 -mt-2 mb-4">{PASSWORD_HINT}</p>
                  <Button
                    type="primary"
                    htmlType="submit"
                    loading={loading}
                    className="w-full h-12 bg-indigo-600 hover:bg-indigo-500 border-none rounded-xl font-bold"
                  >
                    Continue
                  </Button>
                </Form>
              </motion.div>
            )}

            {stage === 'scan' && (
              <motion.div key="scan" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                <div className="text-center mb-6">
                  {qrCode && (
                    <img src={qrCode} alt="Authenticator QR code" className="w-48 h-48 mx-auto rounded-xl bg-white p-2 mb-4" />
                  )}
                  <p className="text-xs text-slate-500 mb-2">Or enter this key manually:</p>
                  <code className="text-sm font-mono text-indigo-400 bg-slate-800 rounded-lg px-3 py-1.5 select-all break-all">
                    {totpSecret}
                  </code>
                </div>

                <Form onFinish={handleConfirm} layout="vertical" requiredMark={false}>
                  <Form.Item name="code" rules={[{ required: true, message: 'Enter the 6-digit code' }]}>
                    <Input
                      placeholder="6-digit code"
                      maxLength={6}
                      className="h-12 rounded-xl bg-slate-800 border-slate-700 text-white text-center text-xl tracking-[0.5em] font-mono placeholder:text-slate-500 placeholder:tracking-normal placeholder:text-sm"
                      autoFocus
                    />
                  </Form.Item>
                  <Button
                    type="primary"
                    htmlType="submit"
                    loading={loading}
                    className="w-full h-12 bg-emerald-600 hover:bg-emerald-500 border-none rounded-xl font-bold"
                  >
                    Confirm & Take Ownership
                  </Button>
                </Form>

                <div className="text-center mt-4">
                  <Button
                    type="link"
                    onClick={() => setStage('redeem')}
                    icon={<ArrowLeftOutlined />}
                    className="text-xs text-slate-500 hover:text-indigo-400"
                  >
                    Back
                  </Button>
                </div>
              </motion.div>
            )}

            {stage === 'done' && (
              <motion.div key="done" initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 20 }}>
                <div className="text-center mb-5">
                  <div className="w-14 h-14 bg-emerald-500/10 rounded-2xl flex items-center justify-center mx-auto mb-3">
                    <CheckCircleOutlined className="text-2xl text-emerald-400" />
                  </div>
                  <h2 className="text-lg font-bold text-white">Handover complete</h2>
                  <p className="text-xs text-slate-400 mt-1">
                    The previous owner has been signed out on every device.
                  </p>
                </div>

                {recoveryCodes.length > 0 && (
                  <>
                    <p className="text-xs text-amber-400 font-semibold mb-2 text-center">
                      Save these recovery codes. They will NOT be shown again.
                    </p>
                    <div className="bg-slate-800 rounded-xl p-4 mb-4">
                      <div className="grid grid-cols-2 gap-2">
                        {recoveryCodes.map((code, i) => (
                          <code key={i} className="text-sm font-mono text-emerald-400 bg-slate-900 rounded px-3 py-2 text-center">
                            {code}
                          </code>
                        ))}
                      </div>
                    </div>
                    <Button
                      onClick={() => {
                        navigator.clipboard.writeText(recoveryCodes.join('\n'));
                        message.success('Copied to clipboard!');
                      }}
                      className="w-full mb-3 h-11 bg-slate-800 border-slate-700 text-slate-300 rounded-xl font-semibold hover:bg-slate-700"
                    >
                      Copy All Codes
                    </Button>
                  </>
                )}

                <Button
                  type="primary"
                  onClick={enterDashboard}
                  className="w-full h-12 bg-indigo-600 hover:bg-indigo-500 border-none rounded-xl font-bold"
                >
                  Open Admin Dashboard
                </Button>
              </motion.div>
            )}
          </AnimatePresence>

          {stage === 'redeem' && (
            <div className="text-center mt-6">
              <Link href="/admin/login" className="text-xs text-slate-600 hover:text-slate-400 transition-colors">
                Back to admin sign in
              </Link>
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
};

export default function AdminHandoverPageWrapper() {
  return (
    <ConfigProvider theme={{ token: { colorPrimary: '#4f46e5', borderRadius: 12 } }}>
      <App>
        <HandoverPage />
      </App>
    </ConfigProvider>
  );
}
