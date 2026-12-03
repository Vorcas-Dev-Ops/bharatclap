import { Request, Response } from 'express';
import { issueSession } from './sessionService';

/**
 * Issues the admin access/refresh cookie pair and shapes the JSON body used by
 * every admin entry point (password login skipped-2FA, 2FA verify, 2FA setup,
 * recovery-code login and ownership handover).
 *
 * `recoveryCodes` are the one-time plaintext codes and are returned only when
 * they have just been generated.
 *
 * `extra` is merged into the response body. Callers use it to report that the
 * session was re-issued after a credential change, so the client knows the
 * token it now holds is the replacement rather than the one it sent.
 */
export async function issueAdminSessionResponse(
  req: Request,
  res: Response,
  user: any,
  recoveryCodes?: string[],
  extra?: Record<string, any>
): Promise<void> {
  const tokenBody = await issueSession(req, res, user, { subject_type: 'admin' });
  // No sub-role default (F2): an admin row without `admin_role` is reported as
  // unassigned so the client and every guard agree that no role applies.
  const effectiveAdminRole = user.admin_role || undefined;
  const token = tokenBody.token || tokenBody.accessToken;

  const response: any = {
    _id: user.id,
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    admin_role: effectiveAdminRole,
    permissions: user.permissions || [],
    token,
    accessToken: token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      admin_role: effectiveAdminRole,
      permissions: user.permissions || [],
      token,
      accessToken: token,
      ...tokenBody,
    },
    ...tokenBody,
  };

  if (extra) {
    Object.assign(response, extra);
  }

  if (recoveryCodes) {
    response.recoveryCodes = recoveryCodes;
    response.recoveryCodesWarning = 'Save these codes securely. They will NOT be shown again.';
  }

  res.json(response);
}
