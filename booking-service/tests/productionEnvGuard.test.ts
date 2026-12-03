/**
 * PRODUCTION ENVIRONMENT GUARD — regression suite.
 *
 * The audit found that a deployment could run with NODE_ENV unset: every
 * `process.env.NODE_ENV === 'production'` guard in the codebase (dev CORS
 * origins, stack traces in error responses, the mock telephony driver) then
 * stayed off, and the compose file even shipped `NODE_ENV:-development` as
 * the default.
 *
 * `validateEnv` (shared/src/config/envValidator.ts) is now called by every
 * service before it listens, and it fails the boot on:
 *   - an unknown NODE_ENV (`prod` used to be silently treated as development)
 *   - a missing required secret
 *   - the mock telephony driver in production
 *   - the built-in development encryption key in production
 *   - a wildcard CORS origin in production
 *   - a missing production-only variable
 */

// The shared config module requires these two at import time, so they have to
// exist before it is loaded.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || 'test-internal-key';

const { validateEnv } = require('@bharatclap/shared');

const ORIGINAL_ENV = { ...process.env };

/** Replaces the process environment for one assertion. */
const withEnv = (patch: Record<string, string | undefined>) => {
  const next: Record<string, string | undefined> = { ...ORIGINAL_ENV, ...patch };
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) delete next[key];
  }
  process.env = next as NodeJS.ProcessEnv;
};

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

/** A production environment that satisfies every rule. */
const productionEnv = {
  NODE_ENV: 'production',
  CORS_ORIGINS: 'https://bharatclap.in',
  ENCRYPTION_KEY: 'a'.repeat(64),
  TELEPHONY_PROVIDER: 'exotel',
};

describe('production environment guard', () => {
  it('rejects an unknown NODE_ENV instead of treating it as development', () => {
    withEnv({ NODE_ENV: 'prod' });
    expect(() => validateEnv({ serviceName: 'test-service' })).toThrow(/not a valid environment/);
  });

  it('accepts a fully configured production environment', () => {
    withEnv(productionEnv);
    expect(() => validateEnv({ serviceName: 'test-service' })).not.toThrow();
  });

  it('rejects the mock telephony driver in production', () => {
    withEnv({ ...productionEnv, TELEPHONY_PROVIDER: 'mock' });
    expect(() => validateEnv({ serviceName: 'test-service', usesTelephony: true })).toThrow(
      /TELEPHONY_PROVIDER=mock is not allowed in production/
    );
  });

  it('rejects an unset telephony provider in production', () => {
    withEnv({ ...productionEnv, TELEPHONY_PROVIDER: undefined });
    expect(() => validateEnv({ serviceName: 'test-service', usesTelephony: true })).toThrow(
      /TELEPHONY_PROVIDER is not set/
    );
  });

  it('allows the mock telephony driver in development', () => {
    withEnv({ NODE_ENV: 'development', TELEPHONY_PROVIDER: 'mock' });
    expect(() => validateEnv({ serviceName: 'test-service', usesTelephony: true })).not.toThrow();
  });

  it('rejects the built-in development encryption key in production', () => {
    withEnv({
      ...productionEnv,
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    expect(() => validateEnv({ serviceName: 'test-service' })).toThrow(
      /ENCRYPTION_KEY is still the built-in development key/
    );
  });

  it('rejects a wildcard CORS origin in production', () => {
    withEnv({ ...productionEnv, CORS_ORIGINS: '*' });
    expect(() => validateEnv({ serviceName: 'test-service' })).toThrow(
      /CORS_ORIGINS must not contain "\*" in production/
    );
  });

  it('rejects a missing production-only variable', () => {
    withEnv(productionEnv);
    expect(() =>
      validateEnv({ serviceName: 'test-service', productionRequiredVars: ['TEST_ONLY_PRODUCTION_SECRET'] })
    ).toThrow(/TEST_ONLY_PRODUCTION_SECRET is not set \(required in production\)/);
  });

  it('does not require production-only variables in development', () => {
    withEnv({ NODE_ENV: 'development' });
    expect(() =>
      validateEnv({ serviceName: 'test-service', productionRequiredVars: ['TEST_ONLY_PRODUCTION_SECRET'] })
    ).not.toThrow();
  });

  it('rejects a missing required secret in every environment', () => {
    withEnv({ ...productionEnv, JWT_SECRET: undefined });
    expect(() => validateEnv({ serviceName: 'test-service' })).toThrow(/JWT_SECRET is not set/);
  });

  it('treats staging like production for the mock telephony driver', () => {
    withEnv({ ...productionEnv, NODE_ENV: 'staging', TELEPHONY_PROVIDER: 'mock' });
    expect(() => validateEnv({ serviceName: 'test-service', usesTelephony: true })).toThrow(
      /TELEPHONY_PROVIDER=mock is not allowed in production/
    );
  });
});