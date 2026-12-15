"use client";

import { useEffectivePermissions } from '@/hooks/useEffectivePermissions';
import { STARTER_KIT_PERMISSIONS } from './permissionCells';

export { STARTER_KIT_PERMISSIONS };

/**
 * What the signed-in admin may do on the Starter Kit screens.
 *
 * The list comes from the server (`effective_permissions`), so it is the same
 * answer the API will give. A missing list resolves to an EMPTY set, which
 * leaves every write action hidden rather than offering one that cannot
 * succeed.
 */
export const useStarterKitPermissions = () => {
  const granted = useEffectivePermissions();

  return {
    canView: granted.has(STARTER_KIT_PERMISSIONS.view),
    canManage: granted.has(STARTER_KIT_PERMISSIONS.manage),
    canSettle: granted.has(STARTER_KIT_PERMISSIONS.settle),
  };
};