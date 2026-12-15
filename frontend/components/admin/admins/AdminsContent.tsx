"use client";

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldCheck, ShieldAlert, UserMinus, RefreshCcw, Mail, Clock, Lock } from 'lucide-react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';
import { useAuth } from '@/context/AuthContext';
import ConfirmationModal from '../common/ConfirmationModal';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';
import { DATE_SHORT } from '@/lib/format';

type AdminRow = {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  admin_role: string;
  status: string;
  two_factor_enabled: boolean;
  is_locked: boolean;
  last_login: string | null;
  created_at: string;
  isSelf?: boolean;
};

type DirectoryPayload = {
  count: number;
  activeCount: number;
  suspendedCount: number;
  byRole: Record<string, number>;
  canRemoveAdmins: boolean;
  currentAdminId?: string;
  admins: AdminRow[];
};

const ROLE_META: Record<string, { label: string; chip: string }> = {
  super_admin: { label: 'Super admin', chip: 'bg-indigo-50 text-indigo-700 border-indigo-100' },
  operations_admin: { label: 'Operations', chip: 'bg-blue-50 text-blue-700 border-blue-100' },
  finance_admin: { label: 'Finance', chip: 'bg-emerald-50 text-emerald-700 border-emerald-100' },
  support_admin: { label: 'Support', chip: 'bg-amber-50 text-amber-700 border-amber-100' },
};

const ROLE_ORDER = ['super_admin', 'operations_admin', 'finance_admin', 'support_admin'];

const roleMeta = (role: string) =>
  ROLE_META[role] || { label: role || 'Unknown', chip: 'bg-slate-50 text-slate-700 border-slate-200' };

const formatDate = (value: string | null) => {
  if (!value) return 'Never';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return 'Never';
  return parsed.toLocaleDateString('en-IN', DATE_SHORT);
};

const AdminsContent = () => {
  const { user } = useAuth();
  const [data, setData] = useState<DirectoryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [denied, setDenied] = useState(false);
  const [target, setTarget] = useState<AdminRow | null>(null);
  const [removeError, setRemoveError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await authFetch(`${API_URL}/users/admin/manage-admins`);
      if (res.status === 403) {
        setDenied(true);
        setData(null);
        return;
      }
      if (!res.ok) {
        setError('Could not load the administrator directory.');
        return;
      }
      setDenied(false);
      setData(await res.json());
    } catch {
      setError('Cannot connect to the server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleRemove = async () => {
    if (!target) return;
    setRemoveError('');
    try {
      const res = await authFetch(`${API_URL}/users/admin/manage-admins/${target.id}`, { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRemoveError(body.message || 'Could not remove this administrator.');
        return;
      }
      setTarget(null);
      await load();
    } catch {
      setRemoveError('Cannot connect to the server.');
    }
  };

  // The only active super admin is the last way into the panel, so the control is
  // disabled here as well as refused by the API.
  const superAdminCount = data?.byRole?.super_admin ?? 0;

  const removeBlockedReason = (admin: AdminRow): string => {
    if (!data?.canRemoveAdmins) return 'Only a super administrator can remove administrators';
    if (admin.isSelf) return 'You cannot remove your own account';
    if (admin.admin_role === 'super_admin' && superAdminCount <= 1) return 'The only super administrator cannot be removed';
    return '';
  };

  const roleBreakdown = useMemo(() => {
    if (!data) return [];
    const seen = new Set([...ROLE_ORDER, ...Object.keys(data.byRole || {})]);
    return [...seen].map((role) => ({ role, total: data.byRole?.[role] ?? 0 })).filter((entry) => entry.total > 0);
  }, [data]);

  return (
    <div className="w-full space-y-8 pb-16">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-6">
        <div>
          <h1 className="text-3xl font-black text-slate-900 tracking-tight">Administrators</h1>
          <p className="text-sm font-medium text-slate-500 mt-1">
            Everyone with access to this panel, and the role each of them signs in with.
          </p>
        </div>
        <button type="button"
          onClick={load}
          disabled={loading}
          className="flex items-center gap-2 px-5 py-2.5 bg-white border border-slate-200 text-slate-600 text-xs font-bold rounded-xl hover:bg-slate-50 transition-colors disabled:opacity-60"
        >
          <RefreshCcw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {denied && (
        <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100 flex items-start gap-4">
          <div className="w-11 h-11 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center flex-shrink-0">
            <Lock size={20} />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-800">Restricted area</h2>
            <p className="text-sm text-slate-500 mt-1">
              Only a super administrator can see the administrator directory and remove other administrators.
              Ask a super administrator if you need one of these accounts retired.
            </p>
          </div>
        </div>
      )}

      {error && !denied && (
        <div className="bg-red-50 border border-red-100 text-red-700 text-sm font-semibold rounded-2xl px-5 py-4">
          {error}
        </div>
      )}

      {!denied && data && (
        <>
          {/* Counts */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
            <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden">
              <div className="absolute top-0 right-0 w-24 h-24 bg-indigo-50 rounded-bl-full -mr-6 -mt-6 pointer-events-none" />
              <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Administrators</p>
              <p className="text-4xl font-black text-slate-900 mt-2 relative z-10">{data.count}</p>
              <p className="text-[11px] font-medium text-slate-500 mt-1">Total accounts with panel access</p>
            </div>
            <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden">
              <div className="absolute top-0 right-0 w-24 h-24 bg-emerald-50 rounded-bl-full -mr-6 -mt-6 pointer-events-none" />
              <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Active</p>
              <p className="text-4xl font-black text-emerald-600 mt-2 relative z-10">{data.activeCount}</p>
              <p className="text-[11px] font-medium text-slate-500 mt-1">Can sign in right now</p>
            </div>
            <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100 relative overflow-hidden">
              <div className="absolute top-0 right-0 w-24 h-24 bg-amber-50 rounded-bl-full -mr-6 -mt-6 pointer-events-none" />
              <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Suspended</p>
              <p className="text-4xl font-black text-amber-600 mt-2 relative z-10">{data.suspendedCount}</p>
              <p className="text-[11px] font-medium text-slate-500 mt-1">Blocked from signing in</p>
            </div>
          </div>

          {/* Role breakdown */}
          <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-100">
            <h2 className="text-sm font-bold text-slate-800 mb-4">Split by role</h2>
            <div className="flex flex-wrap gap-3">
              {roleBreakdown.map(({ role, total }) => {
                const meta = roleMeta(role);
                return (
                  <span
                    key={role}
                    className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-bold ${meta.chip}`}
                  >
                    {meta.label}
                    <span className="text-[11px] font-black bg-white/70 rounded-md px-1.5 py-0.5 border border-current/10">
                      {total}
                    </span>
                  </span>
                );
              })}
            </div>
          </div>

          {/* Directory */}
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="px-6 py-5 border-b border-slate-100">
              <h2 className="text-sm font-bold text-slate-800">Administrator accounts</h2>
              <p className="text-[11px] font-medium text-slate-500 mt-1">
                Removing an account blocks it and signs that person out of every device immediately.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[760px]">
                <thead>
                  <tr className="text-[10px] uppercase tracking-widest text-slate-400 border-b border-slate-100">
                    <th className="px-6 py-3 font-bold">Administrator</th>
                    <th className="px-6 py-3 font-bold">Role</th>
                    <th className="px-6 py-3 font-bold">Status</th>
                    <th className="px-6 py-3 font-bold">2FA</th>
                    <th className="px-6 py-3 font-bold">Last sign-in</th>
                    <th className="px-6 py-3 font-bold text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.admins.map((admin) => {
                    const meta = roleMeta(admin.admin_role);
                    const blockedReason = removeBlockedReason(admin);
                    return (
                      <tr key={admin.id} className="border-b border-slate-50 last:border-0 hover:bg-slate-50/60 transition-colors">
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-3">
                            <div className="w-9 h-9 rounded-xl bg-slate-900 text-white text-[11px] font-black flex items-center justify-center flex-shrink-0">
                              {(admin.name || admin.email).slice(0, 2).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <p className="text-[13px] font-bold text-slate-900 truncate flex items-center gap-2">
                                {admin.name || 'Unnamed'}
                                {admin.isSelf && (
                                  <span className="text-[9px] font-black uppercase tracking-wider text-indigo-600 bg-indigo-50 border border-indigo-100 rounded px-1.5 py-0.5">
                                    You
                                  </span>
                                )}
                              </p>
                              <p className="text-[11px] font-medium text-slate-500 truncate flex items-center gap-1">
                                <Mail size={11} /> {admin.email}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-4">
                          <span className={`inline-flex items-center px-2.5 py-1 rounded-lg border text-[10px] font-black uppercase tracking-wider ${meta.chip}`}>
                            {meta.label}
                          </span>
                        </td>
                        <td className="px-6 py-4">
                          {admin.status === 'active' ? (
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-600">
                              <ShieldCheck size={13} /> Active
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-600">
                              <ShieldAlert size={13} /> Suspended
                            </span>
                          )}
                          {admin.is_locked && (
                            <span className="ml-2 inline-flex items-center gap-1 text-[10px] font-bold text-red-600">
                              <Lock size={10} /> locked
                            </span>
                          )}
                        </td>
                        <td className="px-6 py-4">
                          <span className={`text-[11px] font-bold ${admin.two_factor_enabled ? 'text-slate-700' : 'text-amber-600'}`}>
                            {admin.two_factor_enabled ? 'Enabled' : 'Not set up'}
                          </span>
                        </td>
                        <td className="px-6 py-4">
                          <span className="text-[11px] font-medium text-slate-500 inline-flex items-center gap-1.5">
                            <Clock size={11} /> {formatDate(admin.last_login)}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <button type="button"
                            onClick={() => {
                              setRemoveError('');
                              setTarget(admin);
                            }}
                            disabled={!!blockedReason}
                            title={blockedReason || `Remove ${admin.email}`}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-red-100 text-red-600 text-[10px] font-black uppercase tracking-wider hover:bg-red-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                          >
                            <UserMinus size={13} /> Remove
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {data.admins.length === 0 && (
              <p className="px-6 py-10 text-center text-sm font-medium text-slate-500">
                No administrator accounts found.
              </p>
            )}
          </div>

          <p className="text-[11px] font-medium text-slate-400">
            Signed in as {user?.name || user?.email || 'administrator'}. Removing an account is written to the
            immutable admin activity log.
          </p>
        </>
      )}

      {loading && !data && (
        <div className="h-64 w-full flex items-center justify-center">
          <ServiceIconsLoader size={64} />
        </div>
      )}

      <ConfirmationModal
        isOpen={!!target}
        onClose={() => {
          setTarget(null);
          setRemoveError('');
        }}
        onConfirm={handleRemove}
        title="Remove administrator"
        message={
          target ? (
            <span>
              <span className="block font-bold text-slate-700">{target.email}</span>
              <span className="block mt-1">
                They will be signed out of every device and will not be able to sign in again. This is recorded in
                the audit log.
              </span>
              {removeError && <span className="block mt-2 font-bold text-red-600">{removeError}</span>}
            </span>
          ) : (
            ''
          )
        }
        confirmLabel="Remove access"
        cancelLabel="Keep account"
        variant="danger"
      />
    </div>
  );
};

export default AdminsContent;
