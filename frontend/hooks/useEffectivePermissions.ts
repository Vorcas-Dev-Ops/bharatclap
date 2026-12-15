'use client';

import { useMemo } from 'react';
import { useAuth } from '@/context/AuthContext';

/**
 * The permissions the signed-in admin actually holds.
 *
 * The list comes from the server (`GET /api/users/me` →
 * `effective_permissions`), resolved from the canonical matrix in
 * `@bharatclap/shared` — the same matrix the APIs enforce. There is NO local
 * copy of the rules here, and there must not be one: the copy the admin menu
 * used to keep is exactly what drifted, offering pages and buttons the API
 * then answered 403 for.
 *
 * A missing list (not an admin, an unknown role, an older backend) resolves to
 * an EMPTY set, so a control that needs a permission stays hidden rather than
 * offering an action that cannot succeed.
 */
export const useEffectivePermissions = (): Set<string> => {
  const { user } = useAuth();
  return useMemo(
    () => new Set<string>(user?.effective_permissions ?? []),
    [user?.effective_permissions]
  );
};

/** True when the signed-in admin holds every one of `permissions`. */
export const useHasPermission = (...permissions: string[]): boolean => {
  const granted = useEffectivePermissions();
  return useMemo(
    () => permissions.every((permission) => granted.has(permission)),
    [granted, permissions.join('|')]
  );
};