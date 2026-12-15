/**
 * Issues a partner ID (provider_code) to every partner that does not have one.
 *
 * The provider-service issues these lazily, so a partner whose profile was
 * never opened -- a registration that stopped at the draft step, or an account
 * created by the load-test scripts -- can sit in the registry without one. The
 * admin panel then has to synthesise an identifier out of the raw uuid
 * (BC-GEN-72E7EF), which is what that partner looks like in the list.
 *
 * The same backfill runs once when the service starts; this script is the
 * operator-facing entry point for running it on demand:
 *
 *   npm run migrate:provider-codes
 */
import { connectDB } from '../config/db';
import { backfillProviderCodesBatch } from '../utils/providerIdGenerator';

const BATCH_SIZE = 500;

const run = async () => {
  await connectDB();

  let processed = 0;
  let success = 0;

  // The batch helper is limited to one page of rows, so keep asking for more
  // until it comes back with less than a full batch.
  for (;;) {
    const result = await backfillProviderCodesBatch(BATCH_SIZE);
    processed += result.processed;
    success += result.success;
    if (result.processed < BATCH_SIZE) break;
  }

  console.log(`[migrate:provider-codes] ${success}/${processed} partners issued an ID`);
  process.exit(0);
};

run().catch((error: any) => {
  console.error('[migrate:provider-codes] failed:', error?.message || error);
  process.exit(1);
});
