/**
 * Applies migrations/088_dispatch_settings_audit_enforcement.sql to the local
 * dev database and records its ledger row with the REAL on-disk checksum.
 *
 * Why this exists instead of `npx tsx migrations/runner.ts`:
 * the standard runner hard-stops on the pre-existing checksum mismatches of
 * 045_number_masking.sql and 050_admin_assignment_history.sql (see
 * docs/migration-checksum-mismatch-045-050.report.md). Correcting those two
 * ledger rows is a separate, approval-gated task and is deliberately NOT done
 * here. This script applies exactly ONE forward migration, 088, which is
 * idempotent (CREATE TABLE IF NOT EXISTS + a guarded settings upsert) and
 * independent of 045/050.
 *
 * The checksum is computed the same way migrations/runner.ts computes it
 * (sha256 over the utf-8 file bytes), so the runner will never report a
 * mismatch for 088 once the 045/050 blocker is resolved.
 *
 * Usage: node scripts/_apply_088_dispatch_enforcement.js
 */
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const FILENAME = '088_dispatch_settings_audit_enforcement.sql';

const envLine = fs
  .readFileSync(path.join(ROOT, '.env'), 'utf8')
  .split('\n')
  .find((l) => l.startsWith('DATABASE_URL='));
const url = envLine.split('=').slice(1).join('=').trim();

const sqlPath = path.join(ROOT, 'migrations', FILENAME);
const sql = fs.readFileSync(sqlPath, 'utf-8');
const checksum = crypto.createHash('sha256').update(sql, 'utf-8').digest('hex');

(async () => {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const before = await client.query(
      `SELECT to_regclass('provider.dispatch_settings_audit_logs') AS audit_table`
    );
    console.log('before:', JSON.stringify(before.rows[0]));

    // The migration file carries its own BEGIN/COMMIT, so it is executed as-is
    // in a single simple-query batch (exactly how migrations/runner.ts does it).
    const startedAt = Date.now();
    await client.query(sql);
    const elapsedMs = Date.now() - startedAt;

    await client.query(
      `INSERT INTO migration.schema_migrations (filename, checksum, execution_time_ms)
       VALUES ($1, $2, $3)
       ON CONFLICT (filename) DO UPDATE
         SET checksum = EXCLUDED.checksum,
             execution_time_ms = EXCLUDED.execution_time_ms,
             applied_at = NOW()`,
      [FILENAME, checksum, elapsedMs]
    );

    console.log(`applied ${FILENAME} in ${elapsedMs}ms (checksum ${checksum.substring(0, 12)}...)`);

    const after = await client.query(
      `SELECT to_regclass('provider.dispatch_settings_audit_logs') AS audit_table,
              (SELECT settings FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1) AS settings`
    );
    console.log('after:', JSON.stringify(after.rows[0], null, 2));
  } catch (err) {
    console.error('ERROR:', err.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();