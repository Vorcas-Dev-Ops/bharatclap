/**
 * providerLock.ts
 *
 * A shared, cross-service primitive for provider-scope concurrency: every
 * flow that mutates a provider's schedule (dispatch assignment, extend
 * quote/approve overlap check, recurring occurrence fulfilment) acquires the
 * same transaction-scoped advisory lock keyed on the provider id. That is
 * the only way to serialise operations that write DIFFERENT rows (a new
 * booking in the dispatch path vs. an existing booking being extended)
 * against the same provider's calendar.
 *
 * `pg_advisory_xact_lock` is released automatically at COMMIT/ROLLBACK, so
 * callers must invoke it inside an open `withTransaction`. Lock ordering is
 * by provider UUID text — one call per txn is enough.
 *
 * hashtextextended(text, seed) returns a 64-bit bigint that is stable across
 * sessions on the same database — the same provider id resolves to the same
 * lock key everywhere.
 */
import { getDb } from '../config/db';
import { IST_DATE_KEY_SQL, buildQuotaAdvisoryLockKey } from '@bharatclap/shared';

/**
 * Acquire a transaction-scoped advisory lock for the given provider. Safe to
 * call multiple times inside the same txn (re-entrant advisory locks do not
 * stack, so this just no-ops on the second call).
 */
export const lockProviderAdvisory = async (
  client: any,
  providerId: string | null | undefined
): Promise<boolean> => {
  if (!providerId) return false;
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
    [String(providerId)]
  );
  return true;
};

/**
 * Convenience wrapper for pool-level use. Opens its own implicit txn context
 * inside a withTransaction callback; callers should prefer `lockProviderAdvisory`
 * with the client they already hold.
 */
export const lockProviderAdvisoryOnPool = async (
  providerId: string | null | undefined
): Promise<boolean> => {
  if (!providerId) return false;
  const db = getDb();
  const res = await db.query(
    `SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS acquired`,
    [String(providerId)]
  );
  const acquired = !!res.rows[0]?.acquired;
  if (acquired) {
    await db.query(
      `SELECT pg_advisory_unlock(hashtextextended($1::text, 0))`,
      [String(providerId)]
    ).catch(() => {});
  }
  return acquired;
};

/**
 * Transaction-scoped advisory lock for the DAILY BOOKING QUOTA.
 *
 * The key space is DISJOINT from the calendar provider lock:
 *   calendar : "<providerDocId>"                     (provider.providers.id)
 *   quota    : "quota:<providerUserId>:<dayKey>"     (auth.users.id + IST day)
 *
 * The day key comes from the DATABASE clock, never the Node process clock,
 * so the lock bucket flips exactly at IST midnight:
 *
 *   (NOW() AT TIME ZONE 'Asia/Kolkata')::date  ->  '2026-12-01'
 *
 * Because the quota lock and the assignment UPDATE live in ONE transaction,
 * two concurrent accepts for the same partner cannot both pass the count
 * check: the second blocks on this lock and then observes the first one's
 * committed assignment_history row.
 *
 * LOCK ORDERING (D21): a transaction ALWAYS takes the calendar locks first
 * (sorted by provider id) and the quota lock LAST. A transaction never takes
 * a calendar lock after a quota lock, so no cycle can form between the two
 * key spaces.
 */
export const lockProviderDailyQuotaAdvisory = async (
  client: any,
  providerUserId: string | null | undefined,
  istDateKey?: string
): Promise<string | null> => {
  if (!providerUserId) return null;

  const dayKey =
    istDateKey ??
    (await client.query(IST_DATE_KEY_SQL)).rows[0]?.d;
  if (!dayKey) return null;

  const key = buildQuotaAdvisoryLockKey(String(providerUserId), String(dayKey));
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
    [key]
  );
  return key;
};
