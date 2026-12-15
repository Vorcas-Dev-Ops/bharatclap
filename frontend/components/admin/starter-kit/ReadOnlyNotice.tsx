"use client";

import { Lock } from 'lucide-react';

/**
 * Why the write actions are missing.
 *
 * A read-only admin (support_admin holds `providers:view` but not
 * `providers:update`) reaches this screen, sees the data and finds no Edit
 * button. Without an explanation the screen looks broken; with one it reads
 * as the permission model working as intended.
 */
export default function ReadOnlyNotice({
  permission,
  action = 'changing the Starter Kit',
}: {
  permission: string;
  action?: string;
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
      <Lock size={14} className="mt-0.5 shrink-0 text-slate-400" />
      <p className="text-xs font-medium leading-relaxed text-slate-600">
        Read-only access — {action} requires the{' '}
        <span className="font-black text-slate-800">{permission}</span> permission, which your
        admin role does not hold. The API enforces the same rule regardless of what this screen
        shows.
      </p>
    </div>
  );
}
