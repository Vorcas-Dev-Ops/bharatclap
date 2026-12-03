import fs from 'fs';
import { logger } from '../logger';

export interface EnvValidationOptions {
  serviceName: string;
  /** Vars that must be present in EVERY environment. */
  requiredVars?: string[];
  /** Vars that must be present when NODE_ENV is production (or staging). */
  productionRequiredVars?: string[];
  /**
   * Set by the services that drive a telephony vendor (booking-service and
   * masking-service). The mock driver is refused outside development.
   */
  usesTelephony?: boolean;
}

/**
 * The environments a service may declare. `production` is spelled out in
 * full on purpose: `NODE_ENV=prod` used to be silently treated as
 * development, which turned every production guard off.
 */
export const ALLOWED_NODE_ENVS = ['development', 'test', 'staging', 'production'];

/**
 * The built-in development encryption key. It lives in the source, so it is
 * public knowledge and can never protect real data.
 */
export const DEV_DEFAULT_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// PostgreSQL connection settings are not listed here: `createPgPool()` accepts
// PG_URI / DATABASE_URL / PG_URL, or discrete PG_HOST / PG_PORT / PG_USER /
// PG_PASSWORD / PG_DATABASE with localhost defaults. MongoDB is no longer used.
const COMMON_REQUIRED_VARS = [
  'JWT_SECRET',
  'INTERNAL_SERVICE_KEY',
];

/**
 * Docker writes /.dockerenv inside every container. A container that does not
 * state its environment is a deployment mistake: every `NODE_ENV === 'production'`
 * guard in the codebase would silently stay off.
 */
const runningInContainer = (): boolean => {
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
};

export const validateEnv = (options: EnvValidationOptions): void => {
  const rawEnv = process.env.NODE_ENV;
  const isProdLike = rawEnv === 'production' || rawEnv === 'staging';
  const violations: string[] = [];

  // ── NODE_ENV must be explicit and must be a value we understand ──────────
  if (!rawEnv) {
    if (runningInContainer()) {
      violations.push(
        'NODE_ENV is not set (a container must state its environment explicitly: development|test|staging|production)'
      );
    }
  } else if (!ALLOWED_NODE_ENVS.includes(rawEnv)) {
    violations.push(
      `NODE_ENV='${rawEnv}' is not a valid environment (expected one of: ${ALLOWED_NODE_ENVS.join(', ')})`
    );
  }

  // ── Required secrets ─────────────────────────────────────────────────────
  const required = [...COMMON_REQUIRED_VARS, ...(options.requiredVars || [])];
  for (const varName of required) {
    if (!process.env[varName]) {
      violations.push(`${varName} is not set`);
    }
  }

  // ── Production-only rules ────────────────────────────────────────────────
  if (isProdLike) {
    for (const varName of options.productionRequiredVars || []) {
      if (!process.env[varName]) {
        violations.push(`${varName} is not set (required in production)`);
      }
    }

    // The built-in development key is in the source: it must never be the key
    // that protects production data.
    const encryptionKey = (process.env.ENCRYPTION_KEY || '').trim();
    if (encryptionKey && encryptionKey === DEV_DEFAULT_ENCRYPTION_KEY) {
      violations.push('ENCRYPTION_KEY is still the built-in development key');
    }

    // A wildcard origin combined with credentials is an open CORS policy.
    const corsOrigins = (process.env.CORS_ORIGINS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    if (corsOrigins.includes('*')) {
      violations.push('CORS_ORIGINS must not contain "*" in production');
    }

    if (options.usesTelephony) {
      const telephony = (process.env.TELEPHONY_PROVIDER || '').trim().toLowerCase();
      if (!telephony) {
        violations.push(
          'TELEPHONY_PROVIDER is not set (the mock telephony driver is not allowed in production)'
        );
      } else if (telephony === 'mock') {
        violations.push('TELEPHONY_PROVIDER=mock is not allowed in production');
      }
    }
  }

  if (violations.length > 0) {
    const errorMsg = `[ENV VALIDATION ERROR] Invalid configuration for ${options.serviceName}: ${violations.join('; ')}`;
    logger.error(errorMsg, new Error(errorMsg), {
      service: options.serviceName,
      event: 'ENV_VALIDATION_FAILURE',
      metadata: { violations, isProdLike },
    });

    // Fail closed: an invalid environment must abort startup immediately
    // rather than let the service run with development behaviour.
    throw new Error(errorMsg);
  }

  logger.info(`Environment variables validated successfully for ${options.serviceName}`, {
    service: options.serviceName,
    event: 'ENV_VALIDATION_SUCCESS',
    metadata: { isProdLike },
  });
};