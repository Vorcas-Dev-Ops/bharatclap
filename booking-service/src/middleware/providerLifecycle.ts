/**
 * Shared provider-lifecycle enforcement for booking-service.
 *
 * provider-service already gates suspended/blocked centrally in its `protect`
 * middleware. booking-service cannot rely on that (it trusts a cached JWT user
 * profile), so every booking-service path that acts on a partner's behalf must
 * re-check lifecycle state against the DB-sourced provider row. This helper is
 * the single place that decides the block, so the message/precedence stays in
 * lockstep with auth-service buildAccountState (suspended before blocked).
 */

export interface LifecycleBlock {
  status: number;
  code: string;
  message: string;
}

/**
 * Given a provider row (any shape carrying `status`), return the 403 payload to
 * send, or null when the provider is allowed to proceed.
 */
export function providerLifecycleBlock(provider: { status?: string | null } | null | undefined): LifecycleBlock | null {
  if (!provider || !provider.status) return null;
  // Precedence: suspended is checked before blocked (matches buildAccountState).
  if (provider.status === 'suspended') {
    return { status: 403, code: 'PROVIDER_SUSPENDED', message: 'Provider account is temporarily suspended. Contact support to resolve.' };
  }
  if (provider.status === 'blocked') {
    return { status: 403, code: 'PROVIDER_BLOCKED', message: 'Provider account is blocked. Contact support to resolve.' };
  }
  return null;
}
